import { isAndroid } from "../shared/native.ts";
import { MAX_FETCH_BODY_BYTES, MAX_MESSAGE_BYTES, NATIVE_HOST, publicUrl, type BrowserCommand, type BrowserId, type BrowserResponse } from "../shared/connection.ts";
import { bestHlsVariant, hlsIsEncrypted, parseHlsMaster } from "./hls.ts";
import { CAPTURE_FRAME_NAME, classifyMedia, type Capture } from "./media.ts";
import { resolveCapture } from "../background/integration.ts";
import { vkSearchUrl } from "./vk-search.ts";
import { libSession, LibSessionError } from "./lib-session.ts";
import { cookies } from "./cookies.ts";
import { boundedText, ResponseTooLargeError } from "./response.ts";
import { parseVkVideoUrl } from "../shared/vk.ts";
import { readVkVideo } from "../background/vk.ts";
import { readManifest } from "./manifest.ts";

interface Frame {
    url: string;
    id?: number;
    status?: number;
    ambiguous?: boolean;
    documentId?: string;
}

interface CapturedRequest {
    headers: Record<string, string>;
    credentials: RequestCredentials;
}

interface Probe {
    tabId: number;
    page: Frame;
    selected: Frame;
    resources: Map<string, Capture>;
    requests: Map<string, CapturedRequest>;
    pendingFrameStatuses: Map<number, number>;
    manifestTasks: Set<Promise<unknown>>;
    controller: AbortController;
    ready: boolean;
}

const probes = new Map<number, Probe>();
const operations = new Map<number, AbortController>();
let port: chrome.runtime.Port | undefined;
let searchingVk = false;

export function connectionBusy(): boolean {
    return operations.size > 0;
}
const delay = (milliseconds: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, milliseconds);
    const abort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error("Отменено")); };
    signal?.addEventListener("abort", abort, { once: true });
});

class SourceError extends Error {
    constructor(readonly code: string, message: string, readonly url?: string) { super(message); }
}

function browserId(): BrowserId {
    return /Edg\//.test(navigator.userAgent) ? "edge" : "chrome";
}

function connect(): void {
    if (port) return;
    try {
        const connection = chrome.runtime.connectNative(NATIVE_HOST);
        port = connection;
        connection.onDisconnect.addListener(() => {
            void chrome.runtime.lastError;
            if (port !== connection) return;
            port = undefined;
            for (const controller of operations.values()) controller.abort();
            operations.clear();
        });
        connection.onMessage.addListener((command) => void dispatch(command, connection));
        connection.postMessage({ type: "hello", browser: browserId(), version: 1, userAgent: navigator.userAgent,
            capabilities: ["vk-search", "lib-session"] });
    } catch { port = undefined; }
}

async function browserFetch(command: BrowserCommand, signal: AbortSignal) {
    const url = publicUrl(command.url!);
    const origin = new URL(url).origin;
    const tabs = await chrome.tabs.query({});
    const available = tabs.filter(tab => !tab.incognito && tab.url?.startsWith(`${origin}/`));
    const exact = available.filter(tab => tab.url === url);
    const other = available.filter(tab => tab.url !== url);

    for (const tab of [...exact, ...other]) {
        signal.throwIfAborted();
        const tabId = tab.id;
        if (tabId === undefined) continue;
        const identity = await chrome.tabs.sendMessage(tabId, {
            type: "qbutt:document-fetch:identity",
        }, { frameId: 0 }).catch(() => undefined) as { url?: string; documentToken?: string } | undefined;
        const page = identity?.url;
        const documentToken = identity?.documentToken;
        if (page !== tab.url || typeof documentToken !== "string") continue;

        const token = crypto.randomUUID();
        const target = { frameId: 0 };
        const pending = chrome.tabs.sendMessage(tabId, {
            type: "qbutt:document-fetch",
            token,
            documentToken,
            expectedPage: page,
            url,
            init: command.init,
        }, target) as Promise<{
            status?: number;
            url?: string;
            headers?: Record<string, string>;
            body?: string;
            error?: { code: string; message: string };
        }>;

        let cancellation: Promise<unknown> | undefined;
        const abort = () => {
            cancellation = chrome.tabs.sendMessage(tabId, {
                type: "qbutt:document-fetch:cancel",
                token,
                documentToken,
            }, target).catch(() => undefined);
        };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();

        try {
            const reply = await pending;
            signal.throwIfAborted();
            if (reply?.error) throw new SourceError(reply.error.code, reply.error.message);
            if (!reply || typeof reply.status !== "number" || typeof reply.url !== "string"
                || typeof reply.body !== "string" || !reply.headers || typeof reply.headers !== "object") {
                throw new Error("Браузер вернул неверный ответ источника.");
            }
            publicUrl(reply.url);
            if ([401, 403, 429].includes(reply.status)) {
                throw new SourceError("verification_required", "Откройте источник в браузере, завершите вход или проверку и повторите действие.", url);
            }
            return reply;
        } finally {
            signal.removeEventListener("abort", abort);
            if (cancellation) await cancellation;
        }
    }

    signal.throwIfAborted();
    const response = await fetch(url, { ...command.init, credentials: "include", signal });
    publicUrl(response.url);
    const body = await boundedText(response, MAX_FETCH_BODY_BYTES);
    if ([401, 403, 429].includes(response.status)) {
        throw new SourceError("verification_required", "Откройте источник в браузере, завершите вход или проверку и повторите действие.", command.url);
    }
    return { status: response.status, url: response.url, headers: Object.fromEntries(response.headers), body };
}

async function loaded(tabId: number, signal: AbortSignal): Promise<void> {
    for (;;) {
        signal.throwIfAborted();
        if ((await abortable(chrome.tabs.get(tabId), signal)).status === "complete") return;
        // A source page may keep an advertising frame loading indefinitely.
        // Its own DOM is sufficient for ordinary document navigation.
        try {
            const state = await abortable(commandTab(tabId, { type: "ready" }), signal);
            if (state?.ready) return;
        } catch {
            // The new document may not have received its content script yet.
            signal.throwIfAborted();
        }
        await delay(100, signal);
    }
}

async function commandTab(tabId: number, message: unknown, frameId = 0): Promise<any> {
    return chrome.tabs.sendMessage(tabId, message, { frameId });
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
        operation.then(value => {
            signal.removeEventListener("abort", abort);
            resolve(value);
        }, error => {
            signal.removeEventListener("abort", abort);
            reject(error);
        });
    });
}

async function backgroundTab(url: string, signal: AbortSignal): Promise<chrome.tabs.Tab> {
    const windows = (await abortable(chrome.windows.getAll({ windowTypes: ["normal"] }), signal))
        .filter(window => !window.incognito);
    const window = windows.find((candidate) => candidate.focused) ?? windows[0];
    if (window?.id === undefined) throw new SourceError("browser_required", "Откройте обычное окно выбранного браузера и повторите действие.");
    signal.throwIfAborted();
    return chrome.tabs.create({ url, active: false, windowId: window.id });
}

function vkLoginRedirect(currentUrl: string | undefined, sourceUrl: string): SourceError | undefined {
    if (!currentUrl || !URL.canParse(currentUrl) || new URL(currentUrl).origin !== "https://login.vk.ru") return;
    return new SourceError("login_required", "Войдите в VK Видео в выбранном браузере и повторите действие.", sourceUrl);
}

async function withVkLoginRedirect<T>(
    tabId: number, sourceUrl: string, signal: AbortSignal, navigate: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    const redirect = new AbortController();
    const observe = (details: chrome.webRequest.OnBeforeRedirectDetails) => {
        if (details.tabId !== tabId || details.type !== "main_frame" || details.url !== sourceUrl) return;
        const error = vkLoginRedirect(details.redirectUrl, sourceUrl);
        if (error) redirect.abort(error);
    };
    // VK can issue the redirect long before Chromium commits the login page.
    chrome.webRequest.onBeforeRedirect.addListener(observe, { tabId, types: ["main_frame"], urls: ["http://*/*", "https://*/*"] });
    try {
        return await navigate(AbortSignal.any([signal, redirect.signal]));
    } finally {
        chrome.webRequest.onBeforeRedirect.removeListener(observe);
    }
}

async function searchVk(command: BrowserCommand, signal: AbortSignal) {
    const url = vkSearchUrl(command.query!);
    if (command.url !== url) throw new Error("Invalid VK search address.");
    if (searchingVk) throw new SourceError("browser_busy", "VK search is already running. Try again in a few seconds.");
    searchingVk = true;
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    let opening: Promise<chrome.tabs.Tab> | undefined;
    try {
        bounded.throwIfAborted();
        opening = backgroundTab("about:blank", bounded);
        const tab = await abortable(opening, bounded);
        bounded.throwIfAborted();
        const tabId = tab.id;
        if (tabId === undefined) throw new Error("Could not open VK search in the background.");
        return await withVkLoginRedirect(tabId, url, bounded, async (navigation) => {
            await abortable(chrome.tabs.update(tabId, { muted: true, url }), navigation);
            let previous = "";
            let stable = 0;
            while (true) {
                navigation.throwIfAborted();
                const current = await abortable(chrome.tabs.get(tabId), navigation);
                if (current.url !== url) {
                    const login = vkLoginRedirect(current.url, url);
                    if (login) throw login;
                    if (current.url !== "about:blank") throw new SourceError("browser_check_required", "Open VK Video, complete sign-in or verification, and search again.", url);
                    await delay(250, navigation);
                    continue;
                }
                const state = await abortable(commandTab(tabId, { type: "vk-search", query: command.query }), navigation)
                    .catch(() => undefined);
                navigation.throwIfAborted();
                if (state?.error) throw new SourceError(state.code || "browser_error", state.error, url);
                if (state && state.url !== url) throw new SourceError("selected_content_changed", "VK changed the search page. Search again.", url);
                const snapshot = state?.ready ? JSON.stringify(state.videos) : "";
                stable = snapshot && snapshot === previous ? stable + 1 : 0;
                previous = snapshot;
                if (stable >= 2) return { query: command.query, videos: state.videos };
                await delay(250, navigation);
            }
        });
    } catch (error) {
        if (!signal.aborted && bounded.aborted) {
            throw new SourceError("browser_timeout", "VK search did not finish. Open VK Video and try again.", url);
        }
        throw error;
    } finally {
        const cleanup = opening
            ? opening.then(tab => tab.id === undefined ? undefined : chrome.tabs.remove(tab.id)).catch(() => undefined)
            : Promise.resolve();
        // Keep ownership until a late create/remove settles, even when the reply is canceled.
        void cleanup.then(() => { searchingVk = false; });
        await abortable(cleanup, bounded).catch(() => undefined);
    }
}

async function commandFrame(probe: Probe, message: unknown): Promise<any> {
    if (probe.selected.id === undefined || probe.selected.ambiguous) {
        throw new SourceError("selection_unavailable", "Источник не открыл выбранный плеер однозначно.");
    }
    return commandTab(probe.tabId, message, probe.selected.id);
}

async function mountFrame(probe: Probe, url: string, sourceUrl: string): Promise<void> {
    probe.selected = { url };
    probe.resources.clear();
    probe.requests.clear();
    probe.pendingFrameStatuses.clear();
    // Authorize only the requested child before document_start. Its initial
    // manifest request may finish before the player's DOM is ready.
    probe.ready = true;
    const mounted = await abortable(commandTab(probe.tabId, { type: "frame:mount", url }), probe.controller.signal);
    if (mounted?.error) throw new SourceError(mounted.code, mounted.error, sourceUrl);
    for (;;) {
        probe.controller.signal.throwIfAborted();
        if (probe.selected.id !== undefined) {
            const state = await abortable(commandFrame(probe, { type: "ready" }), probe.controller.signal).catch((error) => {
                if (error instanceof SourceError) throw error;
                probe.controller.signal.throwIfAborted();
                return undefined;
            });
            if (state?.url && state.url !== url) throw new SourceError("selected_content_changed", "Источник перенаправил выбранный плеер на другую страницу.", sourceUrl);
            if (state?.ready) {
                await confirmSelection(probe, sourceUrl);
                return;
            }
        }
        await delay(100, probe.controller.signal);
    }
}

async function navigateFromPage(probe: Probe, url: string, sourceUrl: string): Promise<void> {
    const previousUrl = (await abortable(chrome.tabs.get(probe.tabId), probe.controller.signal)).url;
    probe.page.url = url;
    delete probe.page.status;
    const navigation = await abortable(commandTab(probe.tabId, { type: "navigate", url }), probe.controller.signal);
    if (navigation?.error) throw new SourceError(navigation.code, navigation.error, sourceUrl);
    while ((await abortable(chrome.tabs.get(probe.tabId), probe.controller.signal)).url === previousUrl) {
        await delay(100, probe.controller.signal);
    }
    await loaded(probe.tabId, probe.controller.signal);
    await confirmSelection(probe, sourceUrl);
}

async function fileMetadata(url: string, sourceUrl: string, kind: "file" | "torrent", signal: AbortSignal) {
    let response = await fetch(publicUrl(url), { method: "HEAD", credentials: "include", signal });
    if (response.status === 405 || response.status === 501) {
        response = await fetch(publicUrl(url), { headers: { Range: "bytes=0-0" }, credentials: "include", signal });
    }
    try {
        publicUrl(response.url);
        if (!response.ok) return undefined;
        const type = response.headers.get("content-type") ?? "";
        const disposition = response.headers.get("content-disposition") ?? "";
        const torrent = /application\/x-bittorrent/i.test(type) || /filename[^;]*\.torrent(?:["';]|$)/i.test(disposition);
        const downloadable = torrent || /attachment/i.test(disposition)
            || /^(?:application\/(?:octet-stream|zip|x-rar|vnd\.rar|x-7z-compressed|x-msdownload|x-iso9660-image)|video\/|audio\/)/i.test(type);
        if (!downloadable || kind === "torrent" && !torrent) return undefined;
        const session = await cookies(response.url);
        const headers: Record<string, string> = { Referer: sourceUrl, "User-Agent": navigator.userAgent };
        if (session.length) headers.Cookie = session.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
        return { kind: torrent ? "torrent" : "file", resolver: "direct", url: response.url, headers };
    } finally { await response.body?.cancel().catch(() => undefined); }
}

async function resolveFile(command: BrowserCommand, controller: AbortController) {
    const sourceUrl = publicUrl(command.url!);
    const kind = command.kind === "torrent" ? "torrent" : "file";
    const direct = await fileMetadata(sourceUrl, sourceUrl, kind, controller.signal);
    if (direct) return { ...direct, selection: command.selection ?? {} };
    const response = await fetch(sourceUrl, { credentials: "include", signal: controller.signal });
    if (!response.ok) throw new SourceError([401, 403, 429].includes(response.status) ? "verification_required" : "source_unavailable",
        `Выбранный источник вернул HTTP ${response.status}. Откройте источник и выберите доступное зеркало.`, sourceUrl);
    publicUrl(response.url);
    const body = await boundedText(response);
    const tab = await backgroundTab(chrome.runtime.getURL("connection/parser.html"), controller.signal);
    if (tab.id === undefined) throw new Error("Не удалось открыть источник в фоне.");
    try {
        await loaded(tab.id, controller.signal);
        const links = await chrome.runtime.sendMessage({ type: "file:parse", url: response.url, body }) as { urls: string[]; verification?: boolean };
        if (links?.verification) throw new SourceError("verification_required", "Завершите вход или проверку на выбранном источнике и повторите действие.", sourceUrl);
        if (!Array.isArray(links?.urls) || !links.urls.length) {
            throw new SourceError("file_unavailable", "Источник не отдал ссылку на файл. Откройте выбранное зеркало и повторите действие.", sourceUrl);
        }
        if (links.urls.length !== 1) {
            throw new SourceError("selection_unavailable", "Откройте выбранное зеркало и выберите точный файл для загрузки.", sourceUrl);
        }
        const file = await fileMetadata(links.urls[0]!, sourceUrl, kind, controller.signal);
        if (!file) throw new SourceError("file_unavailable", "Источник не отдал доступный файл. Откройте выбранное зеркало и повторите действие.", sourceUrl);
        return { ...file, selection: command.selection ?? {} };
    } finally { await chrome.tabs.remove(tab.id).catch(() => undefined); }
}

async function fetchManifest(probe: Probe, url: string, credentials: RequestCredentials) {
    publicUrl(url);
    await confirmSelection(probe, probe.page.url);
    const documentId = probe.selected.documentId;
    if (!documentId || probe.selected.ambiguous) {
        throw new SourceError("selected_content_changed", "Документ выбранного плеера изменился.");
    }
    const pending = chrome.scripting.executeScript({
        args: [url, probe.selected.url, probe.selected === probe.page ? "" : CAPTURE_FRAME_NAME, credentials],
        func: readManifest,
        target: { tabId: probe.tabId, documentIds: [documentId] },
        world: "MAIN",
    });
    probe.manifestTasks.add(pending);
    void pending.then(() => probe.manifestTasks.delete(pending), () => probe.manifestTasks.delete(pending));
    const [injection] = await abortable(pending, probe.controller.signal);
    probe.controller.signal.throwIfAborted();
    await confirmSelection(probe, probe.page.url);
    probe.controller.signal.throwIfAborted();
    if (probe.selected.ambiguous || probe.selected.documentId !== documentId
        || !injection || injection.documentId !== documentId || !injection.result) {
        throw new SourceError("selected_content_changed", "Документ выбранного плеера изменился.");
    }
    const response = injection.result;
    if ("error" in response) {
        throw new SourceError(response.error, "Не удалось прочитать манифест выбранного плеера.");
    }
    publicUrl(response.url);
    return response;
}

async function hlsPlaylist(probe: Probe, url: string, visited = new Set<string>(), credentials: RequestCredentials = "same-origin"): Promise<{
    url: string;
    audioUrl?: string;
    subtitles?: { title: string; url: string; language?: string }[];
    family: string[];
    master: boolean;
}> {
    publicUrl(url);
    if (visited.has(url) || visited.size >= 4) throw new Error("Плеер вернул зацикленный HLS-манифест.");
    visited.add(url);
    credentials = probe.requests.get(url)?.credentials ?? credentials;
    const captured = probe.resources.get(url);
    if (captured?.status !== undefined && (captured.status < 200 || captured.status >= 300)) {
        throw new SourceError([401, 403, 429].includes(captured.status) ? "verification_required" : "selection_unavailable",
            "Выбранное качество видео недоступно. Обновите источник и повторите действие.");
    }
    let body = captured?.body;
    let finalUrl = url;
    if (!body) {
        const response = await fetchManifest(probe, url, credentials);
        if (response.status < 200 || response.status >= 300) throw new SourceError([401, 403, 429].includes(response.status) ? "verification_required" : "selection_unavailable",
            "Выбранное качество видео недоступно. Обновите источник и повторите действие.");
        finalUrl = publicUrl(response.url);
        body = response.body;
    }
    if (!/^#EXTM3U/m.test(body)) throw new Error("Плеер не отдал HLS-манифест выбранного качества.");
    if (hlsIsEncrypted(body)) throw new Error("Зашифрованный поток не поддерживается.");
    const master = parseHlsMaster(body, finalUrl);
    const best = bestHlsVariant(master.variants);
    if (!best) {
        if (!/#EXTINF:/.test(body)) throw new Error("HLS-манифест не содержит видео.");
        let pendingSegment = false;
        let segments = 0;
        for (const line of body.split(/\r?\n/).map((line) => line.trim())) {
            if (line.startsWith("#EXTINF:")) {
                if (pendingSegment) throw new Error("HLS-манифест содержит пустой сегмент.");
                pendingSegment = true;
            }
            if (line && !line.startsWith("#")) {
                publicUrl(new URL(line, finalUrl).href);
                if (!pendingSegment) throw new Error("HLS-манифест не подтвердил длительность сегмента.");
                pendingSegment = false;
                segments++;
            }
            for (const uri of line.matchAll(/\bURI="([^"]+)"/g)) publicUrl(new URL(uri[1]!, finalUrl).href);
        }
        if (!segments || pendingSegment) throw new Error("HLS-манифест не содержит адресов видео.");
        return { url: finalUrl, family: [url, finalUrl], master: false };
    }
    const selected = await hlsPlaylist(probe, best.url, new Set(visited), credentials);
    const audio = best.audioGroup ? master.renditions.filter((item) => item.type === "audio" && item.groupId === best.audioGroup && item.url) : [];
    const selectedAudio = audio.length === 1 ? audio[0] : audio.find((item) => item.default);
    if (audio.length > 1 && !selectedAudio) throw new Error("Плеер не подтвердил выбранную аудиодорожку.");
    const audioPlaylist = selectedAudio?.url ? await hlsPlaylist(probe, selectedAudio.url, new Set(visited), credentials) : undefined;
    const audioUrl = audioPlaylist?.url ?? selected.audioUrl;
    const renditions = master.renditions.flatMap((item) => item.url ? [publicUrl(item.url)] : []);
    return {
        ...selected, master: true,
        ...(audioUrl ? { audioUrl } : {}),
        family: [url, finalUrl, ...master.variants.map((variant) => variant.url), ...selected.family,
            ...renditions, ...(audioPlaylist?.family ?? [])],
        subtitles: master.renditions.filter((item) => item.type === "subtitles" && item.url)
            .map((item) => ({ title: item.name, url: publicUrl(item.url!), ...(item.language ? { language: item.language } : {}) })),
    };
}

async function mediaCandidate(probe: Probe, resource: Capture) {
    let url = publicUrl(resource.url);
    let body = resource.body ?? "";
    let kind = classifyMedia(url, resource.contentType, body);
    if (kind === "hls" || kind === "dash") {
        if (!body) {
            const response = await fetchManifest(probe, url, probe.requests.get(url)?.credentials ?? "same-origin");
            if (response.status < 200 || response.status >= 300) throw new SourceError([401, 403, 429].includes(response.status) ? "verification_required" : "selection_unavailable",
                "Плеер не отдал выбранный поток. Обновите источник и повторите действие.");
            url = publicUrl(response.url);
            body = response.body;
            kind = classifyMedia(response.url, response.contentType, body);
        }
        if (kind === "hls") {
            probe.resources.set(url, { ...resource, url, body });
            return { ...await hlsPlaylist(probe, url), resource };
        }
        if (kind === "dash") {
            const validation = await commandFrame(probe, { type: "manifest:validate", body, url });
            if (!validation?.playable) return undefined;
            return { url, family: [url], master: true, resource };
        }
    }
    if (kind === "video" && resource.mediaElement) return { url, family: [url], master: false, resource };
    return undefined;
}

async function resolve(command: BrowserCommand, controller: AbortController) {
    if (command.selection?.captureId) {
        try { return await resolveCapture(publicUrl(command.url!), command.selection); }
        catch (error) {
            if (error instanceof Error && error.message === "unsupported_multi_audio") {
                throw new SourceError("unsupported_multi_audio", "qbutt supports one external audio track. Select one track in qcatch and try again.");
            }
            if (error instanceof Error && error.message === "unsupported_private_tracks") {
                throw new SourceError("unsupported_private_tracks", "These audio or subtitle tracks require separate sign-in. Download them through qcatch instead.");
            }
            throw new SourceError("capture_expired", "Выбранное видео изменилось или передача устарела. Откройте qcatch и передайте видео заново.");
        }
    }
    if (probes.size >= 3) throw new SourceError("browser_busy", "Браузер готовит другое видео. Повторите действие через несколько секунд.");
    const sourceUrl = publicUrl(command.url!);
    const referrer = command.referrer ? publicUrl(command.referrer) : sourceUrl;
    const vk = parseVkVideoUrl(sourceUrl);
    // Create blank, mute, then navigate: background player audio cannot escape.
    const tab = await backgroundTab("about:blank", controller.signal);
    if (tab.id === undefined) throw new Error("Не удалось открыть плеер в фоне.");
    const page: Frame = { id: 0, url: referrer };
    const probe: Probe = {
        tabId: tab.id, page, selected: page, resources: new Map(), requests: new Map(),
        pendingFrameStatuses: new Map(), manifestTasks: new Set(), controller, ready: false,
    };
    probes.set(tab.id, probe);
    try {
        controller.signal.throwIfAborted();
        const navigate = async (signal: AbortSignal) => {
            await abortable(chrome.tabs.update(probe.tabId, { muted: true, url: referrer }), signal);
            await loaded(probe.tabId, signal);
        };
        if (vk && referrer === sourceUrl) await withVkLoginRedirect(probe.tabId, sourceUrl, controller.signal, navigate);
        else await navigate(controller.signal);
        if (referrer !== sourceUrl) {
            page.url = publicUrl((await chrome.tabs.get(tab.id)).url!);
            await confirmSelection(probe, sourceUrl);
            await mountFrame(probe, sourceUrl, sourceUrl);
        }
        await confirmSelection(probe, sourceUrl);
        if (vk) {
            // The source already supplied an exact video URL, including access parameters.
            // Do not turn episode metadata into VK query parameters or sniff recommendations.
            const [script] = await abortable(chrome.scripting.executeScript({
                args: [vk, probe.selected.url],
                func: readVkVideo,
                target: { tabId: probe.tabId, frameIds: [probe.selected.id!] },
                world: "MAIN",
            }), controller.signal);
            const result = script?.result;
            if (!result) throw new SourceError("media_unavailable", "Плеер VK не ответил. Обновите страницу и повторите действие.", sourceUrl);
            if ("error" in result) throw new SourceError("media_unavailable", result.error, sourceUrl);
            const url = publicUrl(result.url);
            const subtitles = result.subtitles.map(track => ({ ...track, url: publicUrl(track.url) }));
            const session = await cookies(url, ...subtitles.map(track => track.url));
            const headers: Record<string, string> = { Referer: result.sourceUrl, "User-Agent": navigator.userAgent };
            await confirmSelection(probe, sourceUrl);
            controller.signal.throwIfAborted();
            return {
                kind: "video", resolver: "direct", url, headers, subtitles, cookies: session,
                sourceUrl: result.sourceUrl, title: result.title, quality: result.quality,
                selection: command.selection ?? {},
            };
        }
        const prepared = await commandFrame(probe, { type: "prepare", selection: command.selection ?? {} });
        if (prepared?.error) throw new SourceError(prepared.code || "selection_unavailable", prepared.error, sourceUrl);
        const selectedUrl = publicUrl(prepared.url);
        if (selectedUrl !== probe.selected.url) {
            if (prepared.embedded || probe.selected !== page) await mountFrame(probe, selectedUrl, sourceUrl);
            else await navigateFromPage(probe, selectedUrl, sourceUrl);
            const confirmed = await commandFrame(probe, { type: "prepare", selection: command.selection ?? {} });
            if (confirmed?.error || confirmed.url !== selectedUrl) throw new SourceError(confirmed?.code || "selection_unavailable", confirmed?.error ?? "Плеер не подтвердил выбор серии и озвучки.", sourceUrl);
        }
        probe.ready = true;
        await commandFrame(probe, { type: "capture:start" });
        await delay(7_000, controller.signal);
        await confirmSelection(probe, sourceUrl);
        const resources = [...probe.resources.values()];
        const available = resources.filter(resource => resource.status === undefined || resource.status >= 200 && resource.status < 300);
        const candidates = (await Promise.all(available.slice(0, 24).map(resource => mediaCandidate(probe, resource)))).filter(value => value !== undefined);
        const byUrl = new Map<string, NonNullable<typeof candidates[number]>>();
        for (const candidate of candidates) {
            if (!byUrl.has(candidate.url) || candidate.master) byUrl.set(candidate.url, candidate);
        }
        const unique = [...byUrl.values()];
        const manifests = unique.filter((candidate) => candidate.master);
        const family = new Set(manifests.flatMap((candidate) => candidate.family));
        const unrelated = unique.filter((candidate) => !candidate.master && !family.has(candidate.url));
        const pool = manifests.length ? [...manifests, ...unrelated] : unique;
        if (!pool.length) {
            const problem = await commandFrame(probe, { type: "problem" });
            if (problem?.error) throw new SourceError(problem.code, problem.error, sourceUrl);
            const failed = resources.find(resource => resource.status !== undefined && (resource.status < 200 || resource.status >= 300)
                && classifyMedia(resource.url, resource.contentType, resource.body) !== "unknown");
            if (failed) {
                throw new SourceError([401, 403, 429].includes(failed.status!) ? "verification_required" : "selection_unavailable",
                    `Плеер вернул HTTP ${failed.status}. Обновите источник и повторите действие.`, sourceUrl);
            }
        }
        if (pool.length !== 1) {
            throw new SourceError(pool.length ? "selection_unavailable" : "media_unavailable", pool.length ? "Плеер вернул несколько потоков. Откройте нужную серию в источнике и повторите действие."
                : "Плеер не отдал доступный поток. Откройте источник, запустите нужную серию и повторите действие.", sourceUrl);
        }
        const selected = pool[0]!;
        const headers: Record<string, string> = { Referer: selected.resource.initiator ?? selectedUrl, ...probe.requests.get(selected.resource.url)?.headers, "User-Agent": navigator.userAgent };
        for (const name of Object.keys(headers)) {
            if (name.toLowerCase() === "cookie") delete headers[name];
        }
        const sourceUrls = [selected.url];
        if ("audioUrl" in selected && selected.audioUrl) sourceUrls.push(selected.audioUrl);
        if ("subtitles" in selected) sourceUrls.push(...selected.subtitles.map(track => track.url));
        const sessionCookies = await cookies(...sourceUrls);
        await confirmSelection(probe, sourceUrl);
        return {
            kind: "video", resolver: "direct", url: selected.url, headers, cookies: sessionCookies,
            selection: command.selection ?? {},
            ...("audioUrl" in selected && selected.audioUrl ? { audioUrl: selected.audioUrl } : {}),
            ...("subtitles" in selected && selected.subtitles?.length ? { subtitles: selected.subtitles } : {}),
        };
    } finally {
        probes.delete(tab.id);
        await chrome.tabs.remove(tab.id).catch(() => undefined);
        await Promise.allSettled(probe.manifestTasks);
    }
}

async function confirmSelection(probe: Probe, sourceUrl: string): Promise<void> {
    const currentUrl = (await chrome.tabs.get(probe.tabId)).url;
    if (currentUrl !== probe.page.url) {
        if (probe.page.url === sourceUrl && parseVkVideoUrl(sourceUrl)) {
            const login = vkLoginRedirect(currentUrl, sourceUrl);
            if (login) throw login;
        }
        throw new SourceError("selected_content_changed", "Источник перенаправил выбранный плеер на другую страницу. Выберите доступный вариант в источнике.", sourceUrl);
    }
    if (probe.selected !== probe.page) {
        const state = await commandFrame(probe, { type: "ready" });
        if (state?.url !== probe.selected.url) {
            throw new SourceError("selected_content_changed", "Источник перенаправил выбранный плеер на другую страницу. Выберите доступный вариант в источнике.", sourceUrl);
        }
    }
    for (const frame of [probe.page, probe.selected]) {
        if (frame.status && frame.status >= 400) {
            throw new SourceError([401, 403, 429].includes(frame.status) ? "verification_required" : "source_unavailable",
                `Выбранный плеер вернул HTTP ${frame.status}. Откройте источник и выберите доступный вариант.`, sourceUrl);
        }
    }
}

chrome.webRequest.onCompleted.addListener((details) => {
    const probe = probes.get(details.tabId);
    if (!probe || !["main_frame", "sub_frame"].includes(details.type)) return;
    if (details.frameId === 0) probe.page.status = details.statusCode;
    if (details.frameId === probe.selected.id) probe.selected.status = details.statusCode;
    else if (probe.selected !== probe.page && probe.selected.id === undefined
        && details.parentFrameId === 0 && details.url === probe.selected.url) {
        // Navigation can complete before the isolated document announces ownership.
        if (probe.pendingFrameStatuses.size >= 128 && !probe.pendingFrameStatuses.has(details.frameId)) {
            probe.selected.ambiguous = true;
        } else {
            probe.pendingFrameStatuses.set(details.frameId, details.statusCode);
        }
    }
}, { urls: ["http://*/*", "https://*/*"] });

chrome.runtime.onMessage.addListener((message, sender, respond) => {
    const probe = sender.tab?.id === undefined ? undefined : probes.get(sender.tab.id);
    if (!probe || sender.url !== probe.selected.url) return;
    if (message?.type === "frame:ready") {
        if (probe.selected !== probe.page) {
            if (message.frameName !== CAPTURE_FRAME_NAME || message.directChild !== true
                || sender.frameId === undefined || sender.frameId <= 0) return;
            if (probe.selected.id !== undefined && probe.selected.id !== sender.frameId) {
                probe.selected.ambiguous = true;
            } else {
                probe.selected.id = sender.frameId;
                const status = probe.pendingFrameStatuses.get(sender.frameId);
                if (status !== undefined) probe.selected.status = status;
                probe.pendingFrameStatuses.clear();
            }
        }
        if (sender.frameId === probe.selected.id && sender.documentId) {
            if (probe.selected.documentId && probe.selected.documentId !== sender.documentId) probe.selected.ambiguous = true;
            else probe.selected.documentId = sender.documentId;
        }
        if (probe.ready && !probe.selected.ambiguous && sender.frameId === probe.selected.id) respond({ capture: true });
        return;
    }
    if (!probe.ready || probe.selected.ambiguous || sender.frameId !== probe.selected.id
        || !probe.selected.documentId || sender.documentId !== probe.selected.documentId) return;
    if (message?.type !== "capture" || !message.payload || typeof message.payload.url !== "string") return;
    try {
        const payload = message.payload as Capture;
        publicUrl(payload.url);
        if (typeof payload.body === "string" && payload.body.length > 512 * 1024
            || payload.status !== undefined && (!Number.isInteger(payload.status) || payload.status < 0 || payload.status > 599)
            || probe.resources.size >= 128 && !probe.resources.has(payload.url)) return;
        const previous = probe.resources.get(payload.url);
        const body = payload.body ?? (payload.status === undefined ? previous?.body ?? "" : "");
        probe.resources.set(payload.url, { ...previous, ...payload, body,
            mediaElement: !!(payload.mediaElement || previous?.mediaElement) });
    } catch { /* Captured page data is untrusted. */ }
});

const collectHeaders = (details: chrome.webRequest.OnBeforeSendHeadersDetails): undefined => {
    const probe = probes.get(details.tabId);
    if (!probe || details.frameId !== probe.selected.id) return;
    if (probe.requests.size >= 128 && !probe.requests.has(details.url)) return;
    const headers: Record<string, string> = {};
    for (const header of details.requestHeaders ?? []) {
        if (header.value && /^(?:authorization|origin|referer|user-agent|x-[\w-]+)$/i.test(header.name)) headers[header.name] = header.value;
    }
    const credentialed = details.requestHeaders?.some(header => header.name.toLowerCase() === "cookie") ?? false;
    probe.requests.set(details.url, { headers, credentials: credentialed ? "include" : "same-origin" });
    return undefined;
};
try {
    chrome.webRequest.onBeforeSendHeaders.addListener(collectHeaders, { urls: ["http://*/*", "https://*/*"] }, ["requestHeaders", "extraHeaders"]);
} catch {
    chrome.webRequest.onBeforeSendHeaders.addListener(collectHeaders, { urls: ["http://*/*", "https://*/*"] }, ["requestHeaders"]);
}

async function dispatch(value: unknown, connection: chrome.runtime.Port): Promise<void> {
    if (connection !== port || !value || typeof value !== "object") return;
    const command = value as BrowserCommand;
    if (!Number.isSafeInteger(command.id) || !["cookies", "fetch", "resolve", "vk-search", "lib-session", "cancel"].includes(command.method)) return;
    if (command.method === "cancel") { operations.get(command.id)?.abort(); return; }
    const controller = new AbortController();
    operations.set(command.id, controller);
    const response: BrowserResponse = { id: command.id };
    try {
        if (operations.size > 16) throw new SourceError("browser_busy", "Браузер занят. Повторите действие.");
        publicUrl(command.url!);
        if (command.method === "cookies") response.result = await cookies(command.url!);
        if (command.method === "lib-session") response.result = await libSession(command.url!, controller.signal);
        if (command.method === "fetch") response.result = await browserFetch(command, controller.signal);
        if (command.method === "vk-search") response.result = await searchVk(command, controller.signal);
        if (command.method === "resolve") response.result = command.kind && command.kind !== "video"
            ? await resolveFile(command, controller) : await resolve(command, controller);
        if (new TextEncoder().encode(JSON.stringify(response)).byteLength > MAX_MESSAGE_BYTES) throw new ResponseTooLargeError();
    } catch (error) {
        response.result = undefined;
        const url = command.method === "resolve" ? command.url : error instanceof SourceError ? error.url : undefined;
        response.error = {
            code: error instanceof SourceError || error instanceof LibSessionError ? error.code
                : error instanceof ResponseTooLargeError ? "response_too_large"
                : controller.signal.aborted ? "canceled" : "browser_error",
            message: command.method === "lib-session" ? "Could not read the Lib browser session."
                : error instanceof Error ? error.message : "Не удалось прочитать источник.",
            ...(!controller.signal.aborted && url ? { url } : {}),
        };
    } finally {
        if (operations.get(command.id) === controller) operations.delete(command.id);
    }
    if (port === connection) connection.postMessage(response);
}

if (!isAndroid) {
    chrome.runtime.onStartup.addListener(connect);
    chrome.runtime.onInstalled.addListener(connect);
    chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === "qbutt:connect") connect(); });
    void chrome.alarms.create("qbutt:connect", { periodInMinutes: 0.5 });
    connect();
}
