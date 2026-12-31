import { render } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  audioResourcesForSource,
  bestResource,
  buildCurrentJob,
  compareResources,
  defaultAudioSelection,
} from "../shared/jobs.ts";
import type {
  CapturedResource,
  Container,
  PopupPreferences,
  QueueSnapshot,
  TabState,
  YummyBatchResult,
  YummyCatalog,
  YummyContext,
  YummyEstimate,
} from "../shared/types.ts";
import { yummySourceKey } from "../shared/yummy.ts";
import { youtubeVideoUrl } from "../shared/youtube.ts";
import { YoutubePanel } from "./youtube.tsx";
import { PlatformPanel } from "./platform.tsx";
import { platformReference } from "../shared/platforms.ts";
import { Queue } from "./downloads.tsx";
import {
  EpisodePicker,
  fileSize,
  ToggleList,
  trackLabel,
  YummySourcePicker,
} from "./selection.tsx";
import { isAndroid } from "../shared/native.ts";
import { ProductActions } from "./products.tsx";
import { itemCount } from "../shared/localization.ts";
import {
  ErrorNotice,
  Header,
  LanguageProvider,
  useLanguage,
} from "./language.tsx";

const EMPTY_QUEUE: QueueSnapshot = { items: [], revision: 0 };
type StateReply = TabState | { error: string };

if (!chrome.extension.getViews({ type: "popup" }).includes(window)) {
  document.documentElement.classList.add("full-page");
}

function quality(resource: CapturedResource): string {
  const resolution = resource.url.match(
    /(?:^|[/_.-])(2160|1440|1080|720|576|480|360)(?:p|[/_.-]|$)/i,
  )?.[1];
  if (resolution) return `${resolution}p`;
  if (resource.body?.includes("#EXT-X-STREAM-INF")) return "HLS max";
  if (resource.kind === "dash") return "DASH max";
  return resource.kind.toUpperCase();
}

function providerName(resource: CapturedResource, fallback: string): string {
  if (resource.provider === "alloha") return "Alloha";
  if (resource.provider === "cdnvideohub") return "CDNVideoHub";
  if (resource.provider === "kodik") return "Kodik";
  try {
    return new URL(resource.url).hostname.replace(/^www\./, "");
  } catch {
    return fallback;
  }
}

function UniversalApp() {
  const { language, t } = useLanguage();
  const [state, setState] = useState<TabState>();
  const [queue, setQueue] = useState<QueueSnapshot>(EMPTY_QUEUE);
  const [tabId, setTabId] = useState<number>();
  const [sourceId, setSourceId] = useState("");
  const [audioIds, setAudioIds] = useState<Set<string>>(new Set());
  const [audioTouched, setAudioTouched] = useState(false);
  const [subtitleIds, setSubtitleIds] = useState<Set<string>>(new Set());
  const [subtitlesTouched, setSubtitlesTouched] = useState(false);
  const [container, setContainer] = useState<Container>("mkv");
  const [yummy, setYummy] = useState<YummyContext>();
  const [yummySourceKeys, setYummySourceKeys] = useState<Set<string>>(
    new Set(),
  );
  const [yummySourcesTouched, setYummySourcesTouched] = useState(false);
  const [yummyEstimate, setYummyEstimate] = useState<YummyEstimate>();
  const [estimating, setEstimating] = useState(false);
  const [loadingPlayer, setLoadingPlayer] = useState(false);
  const estimateVersion = useRef(0);
  const [episodes, setEpisodes] = useState<Set<number>>(new Set());
  const [episodesTouched, setEpisodesTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState<string>();

  const primary = useMemo(
    () =>
      (state?.resources ?? [])
        .filter((resource) =>
          ["dash", "hls", "video", "audio"].includes(resource.kind),
        )
        .sort(compareResources),
    [state?.revision],
  );
  const audio = useMemo(
    () =>
      audioResourcesForSource(state?.resources ?? [], sourceId),
    [state?.revision, sourceId],
  );
  const subtitles = useMemo(
    () =>
      (state?.resources ?? []).filter(
        (resource) => resource.kind === "subtitle",
      ),
    [state?.revision],
  );
  const yummySourceSignature =
    yummy?.sources.map(yummySourceKey).join("\u0001") ?? "";
  const frames = [...new Set(primary.map((resource) => resource.frameId))].sort((left, right) => left - right);

  useEffect(() => {
    void chrome.tabs
      .query({ active: true, currentWindow: true })
      .then(async ([tab]) => {
        if (tab?.id === undefined) return;
        setTabId(tab.id);
        const [nextState, nextQueue] = await Promise.all([
          chrome.runtime.sendMessage({
            tabId: tab.id,
            type: "state:get",
          }) as Promise<StateReply>,
          chrome.runtime.sendMessage({
            type: "queue:get",
          }) as Promise<QueueSnapshot>,
        ]);
        if ("error" in nextState) throw new Error(nextState.error);
        const preferences = (await chrome.runtime.sendMessage({
          pageUrl: nextState.page.url,
          tabId: tab.id,
          type: "preferences:get",
        })) as PopupPreferences | undefined;
        setState(nextState);
        setQueue(nextQueue);
        setContainer(preferences?.container ?? "mkv");

        const best = bestResource(nextState.resources);
        const preferredSource = preferences?.sourceId;
        const nextSourceId = preferredSource &&
          nextState.resources.some((resource) => resource.id === preferredSource)
          ? preferredSource : (best?.id ?? "");
        setSourceId(nextSourceId);
        const nextAudio = audioResourcesForSource(nextState.resources, nextSourceId);
        const nextSubtitles = nextState.resources.filter(
          (resource) => resource.kind === "subtitle",
        );
        const restoreAudio = preferences?.audioSelectionTouched === true;
        const restoreSubtitles = preferences?.subtitleSelectionTouched === true;
        setAudioIds(
          new Set(
            restoreAudio
              ? preferences.audioIds.filter((id) =>
                  nextAudio.some((resource) => resource.id === id),
                )
              : defaultAudioSelection(nextAudio),
          ),
        );
        setSubtitleIds(
          new Set(
            restoreSubtitles
              ? preferences.subtitleIds.filter((id) =>
                  nextSubtitles.some((resource) => resource.id === id),
                )
              : nextSubtitles.map((resource) => resource.id),
          ),
        );
        setAudioTouched(restoreAudio);
        setSubtitlesTouched(restoreSubtitles);

        if (nextState.page.yummy) {
          const discovered = (await chrome.runtime.sendMessage({
            tabId: tab.id,
            type: "yummy:options",
          })) as (YummyContext & { error?: string }) | undefined;
          let context =
            discovered && !("error" in discovered)
              ? discovered
              : nextState.page.yummy;
          const preferredPlayer = preferences?.yummy?.player;
          if (
            preferredPlayer &&
            preferredPlayer !== context.player &&
            context.playerOptions.includes(preferredPlayer)
          ) {
            const catalog = (await chrome.runtime
              .sendMessage({
                player: preferredPlayer,
                tabId: tab.id,
                type: "yummy:catalog",
              })
              .catch(() => undefined)) as
              (YummyCatalog & { error?: string }) | undefined;
            if (catalog && !catalog.error) context = catalog.context;
          }
          setYummy(context);
          const sourceKeys = context.sources.map(yummySourceKey);
          const restoreSources =
            preferences?.yummy?.player === context.player &&
            preferences.yummy.sourcesTouched === true;
          setYummySourceKeys(
            new Set(
              restoreSources
                ? preferences.yummy?.sourceKeys?.filter((key) =>
                    sourceKeys.includes(key),
                  )
                : sourceKeys,
            ),
          );
          setYummySourcesTouched(restoreSources);
          const available = new Set(context.episodes.available);
          const preferredYummy = preferences?.yummy;
          const restoreEpisodes = preferredYummy?.episodesTouched === true;
          setEpisodes(
            new Set(
              restoreEpisodes
                ? preferredYummy.episodes.filter((episode) =>
                    available.has(episode),
                  )
                : [
                    available.has(context.episode)
                      ? context.episode
                      : (context.episodes.available[0] ?? context.episode),
                  ],
            ),
          );
          setEpisodesTouched(restoreEpisodes);
        }
        setReady(true);
      })
      .catch((error: unknown) => {
        setNotice(error instanceof Error ? error.message : String(error));
        setReady(true);
      });
  }, []);

  useEffect(() => {
    if (!state) return;
    const best = bestResource(state.resources);
    if (
      !sourceId ||
      !state.resources.some((resource) => resource.id === sourceId)
    )
      setSourceId(best?.id ?? "");
    if (!audioTouched)
      setAudioIds(new Set(defaultAudioSelection(audio)));
    else
      setAudioIds((previous) => new Set([...previous].filter((id) => audio.some((item) => item.id === id))));
    if (!subtitlesTouched)
      setSubtitleIds(new Set(subtitles.map((resource) => resource.id)));
  }, [state?.revision, sourceId, audioTouched, subtitlesTouched]);

  useEffect(() => {
    if (!ready || !state || tabId === undefined) return;
    const preferences: PopupPreferences = {
      audioIds: [...audioIds],
      audioSelectionTouched: audioTouched,
      container,
      pageUrl: state.page.url,
      sourceId,
      subtitleIds: [...subtitleIds],
      subtitleSelectionTouched: subtitlesTouched,
      ...(yummy
        ? {
            yummy: {
              episodes: [...episodes].sort((a, b) => a - b),
              episodesTouched,
              player: yummy.player,
              sourceKeys: [...yummySourceKeys],
              sourcesTouched: yummySourcesTouched,
            },
          }
        : {}),
    };
    void chrome.runtime
      .sendMessage({ preferences, tabId, type: "preferences:set" })
      .catch(() => undefined);
  }, [
    ready,
    state?.page.url,
    tabId,
    sourceId,
    audioIds,
    audioTouched,
    subtitleIds,
    subtitlesTouched,
    container,
    yummy?.player,
    yummySourceKeys,
    yummySourcesTouched,
    episodes,
    episodesTouched,
  ]);

  useEffect(() => {
    if (tabId === undefined) return;
    const listener = (message: unknown) => {
      const update = message as {
        pageUrl?: string;
        queue?: QueueSnapshot;
        tabId?: number;
        type?: string;
      };
      if (update.type === "queue:changed" && update.queue)
        setQueue(update.queue);
      if (
        (update.type === "state:reset" || update.type === "state:updated") &&
        update.tabId === tabId
      ) {
        if (
          state &&
          update.pageUrl !== undefined &&
          update.pageUrl !== state.page.url
        ) {
          setReady(false);
          setYummy(undefined);
          setEpisodes(new Set());
          setYummySourceKeys(new Set());
          window.location.reload();
          return;
        }
        void chrome.runtime
          .sendMessage({ tabId, type: "state:get" })
          .then((nextState: StateReply) => {
            if ("error" in nextState) setNotice(nextState.error);
            else setState(nextState);
          })
          .catch((error: unknown) => setNotice(error instanceof Error ? error.message : String(error)));
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [state?.page.url, tabId]);

  useEffect(() => {
    const version = ++estimateVersion.current;
    if (!ready || !yummy || tabId === undefined) return;
    const selectedEpisodes = [...episodes].sort((left, right) => left - right);
    if (yummy.sources.length === 0 || selectedEpisodes.length === 0) {
      setEstimating(false);
      setYummyEstimate(undefined);
      return;
    }
    setEstimating(true);
    setYummyEstimate(undefined);
    const timer = window.setTimeout(() => {
      void chrome.runtime
        .sendMessage({
          request: {
            container: "mkv",
            context: yummy,
            episodes: selectedEpisodes,
            pageUrl: state?.page.url ?? "",
            selectedSources: yummy.sources,
            tabId,
          },
          type: "yummy:estimate",
        })
        .then((estimate: YummyEstimate & { error?: string }) => {
          if (
            estimateVersion.current === version &&
            !estimate.error &&
            Array.isArray(estimate.tracks)
          ) {
            setYummyEstimate(estimate);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (estimateVersion.current === version) setEstimating(false);
        });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [
    ready,
    state?.page.url,
    tabId,
    yummy?.player,
    yummySourceSignature,
    episodes,
  ]);

  const selectYummyPlayer = async (player: string) => {
    if (!state || tabId === undefined || !yummy || player === yummy.player)
      return;
    const pageUrl = state.page.url;
    setLoadingPlayer(true);
    setNotice(undefined);
    try {
      const catalog = (await chrome.runtime.sendMessage({
        player,
        tabId,
        type: "yummy:catalog",
      })) as YummyCatalog & { error?: string };
      if (catalog.error) throw new Error(catalog.error);
      const current = (await chrome.runtime.sendMessage({
        tabId,
        type: "state:get",
      })) as TabState & { error?: string };
      if (current.error) throw new Error(current.error);
      if (current.page.url !== pageUrl)
        throw new Error("Страница аниме изменилась. Откройте popup заново.");
      setYummy(catalog.context);
      setYummySourceKeys(new Set(catalog.context.sources.map(yummySourceKey)));
      setYummySourcesTouched(false);
      setYummyEstimate(undefined);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingPlayer(false);
    }
  };

  const enqueue = async () => {
    if (!state || tabId === undefined || (!yummy && !sourceId)) return;
    setBusy(true);
    setNotice(undefined);
    try {
      if (yummy) {
        if (episodes.size === 0) throw new Error("Выберите хотя бы одну серию");
        const selectedSources = yummy.sources.filter((source) =>
          yummySourceKeys.has(yummySourceKey(source)),
        );
        if (selectedSources.length === 0)
          throw new Error("Выберите хотя бы одну озвучку или субтитры");
        const result = (await chrome.runtime.sendMessage({
          request: {
            container: "mkv",
            context: yummy,
            episodes: [...episodes].sort((a, b) => a - b),
            pageUrl: state.page.url,
            selectedSources,
            tabId,
          },
          type: "yummy:batch",
        })) as YummyBatchResult & { error?: string };
        if (result.error) throw new Error(result.error);
        setQueue(result.queue);
      } else {
        const job = buildCurrentJob(
          state,
          sourceId,
          [...audioIds],
          [...subtitleIds],
          container,
        );
        const nextQueue = (await chrome.runtime.sendMessage({
          jobs: [job],
          type: "queue:add",
        })) as QueueSnapshot;
        setQueue(nextQueue);
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const found = primary.length > 0;
  const hasMedia = found || Boolean(yummy);
  const selectedSource = primary.find((resource) => resource.id === sourceId);
  const yummyAudio =
    yummy?.sources.filter((source) => source.kind === "audio") ?? [];
  const yummySubtitles =
    yummy?.sources.filter((source) => source.kind === "subtitle") ?? [];
  const estimatedSizes = new Map(
    yummyEstimate?.tracks.flatMap((track) =>
      track.bytes ? [[track.key, track.bytes] as const] : [],
    ) ?? [],
  );
  const selectedEstimateBytes = [...yummySourceKeys].reduce(
    (total, key) => total + (estimatedSizes.get(key) ?? 0),
    0,
  );
  const enqueueLabel = busy
    ? t(yummy ? "Собираем дорожки…" : "Добавляем…")
    : yummy
      ? t("Скачать {episodes}", {
          episodes: itemCount(language, episodes.size, "episodes"),
        })
      : t(selectedSource?.kind === "audio" ? "Скачать аудио" : "Скачать видео");

  return (
    <main class="shell">
      <Header />

      {!ready && (
        <section class="empty-state loading">
          <h1>{t("Смотрим страницу")}</h1>
          <i />
        </section>
      )}

      {ready && !hasMedia && (
        <section class="empty-state">
          <h1>{t(state ? "Запустите видео" : "Страница недоступна")}</h1>
          {state && (
            <p>
              {t("После начала воспроизведения здесь появятся качество, звук и субтитры.")}
            </p>
          )}
        </section>
      )}

      {ready && hasMedia && (
        <section class="download-panel">
          <div class="page-heading">
            <h1>{state?.page.title || t("Текущая страница")}</h1>
          </div>

          {found && !yummy && (
            <label class="field source-field">
              <span>{t("Источник")}</span>
              <select
                value={sourceId}
                onChange={(event) => setSourceId(event.currentTarget.value)}
              >
                {primary.map((resource) => (
                  <option value={resource.id} key={resource.id}>
                    {resource.hlsRendition
                      ? trackLabel(resource, language)
                      : `${resource.name || providerName(resource, t("Источник"))} [${quality(resource)}]`}
                    {resource.episode !== undefined ? ` ${t("Серия {number}", { number: resource.episode })}` : ""}
                    {frames.length > 1 ? ` ${t("Плеер {number}", { number: frames.indexOf(resource.frameId) + 1 })}` : ""}
                  </option>
                ))}
              </select>
            </label>
          )}

          {yummy && (
            <section class="yummy-options">
              <div class="yummy-controls">
                <label class="field">
                  <span>{t("Плеер")}</span>
                  <select
                    disabled={loadingPlayer}
                    value={yummy.player}
                    onChange={(event) =>
                      void selectYummyPlayer(event.currentTarget.value)
                    }
                  >
                    {yummy.playerOptions.map((option) => (
                      <option value={option} key={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </label>
                <YummySourcePicker
                  estimating={estimating}
                  title={t("Озвучки")}
                  sources={yummyAudio}
                  selected={yummySourceKeys}
                  sizeByKey={estimatedSizes}
                  onChange={(keys) => {
                    setYummySourcesTouched(true);
                    setYummySourceKeys(keys);
                  }}
                />
                <YummySourcePicker
                  estimating={estimating}
                  title={t("Субтитры")}
                  sources={yummySubtitles}
                  selected={yummySourceKeys}
                  sizeByKey={estimatedSizes}
                  onChange={(keys) => {
                    setYummySourcesTouched(true);
                    setYummySourceKeys(keys);
                  }}
                />
              </div>
              <EpisodePicker
                context={yummy}
                selected={episodes}
                onChange={(next) => {
                  setEpisodesTouched(true);
                  setEpisodes(next);
                }}
              />
            </section>
          )}

          {!yummy && (audio.length > 0 || subtitles.length > 0) && (
            <section class="track-section">
              <ToggleList
                title={t("Аудиодорожки")}
                resources={audio}
                selected={audioIds}
                onChange={(ids) => {
                  setAudioTouched(true);
                  setAudioIds(ids);
                }}
              />
              <ToggleList
                title={t("Субтитры")}
                resources={subtitles}
                selected={subtitleIds}
                onChange={(ids) => {
                  setSubtitlesTouched(true);
                  setSubtitleIds(ids);
                }}
              />
            </section>
          )}

          <div class="download-actions">
            {!yummy && (
              <div class="segmented">
                <button
                  class={container === "mkv" ? "selected" : ""}
                  type="button"
                  aria-pressed={container === "mkv"}
                  onClick={() => setContainer("mkv")}
                >
                  MKV
                </button>
                <button
                  class={container === "mp4" ? "selected" : ""}
                  type="button"
                  aria-pressed={container === "mp4"}
                  onClick={() => setContainer("mp4")}
                >
                  MP4
                </button>
              </div>
            )}
            {yummy && (
              <span class="estimate-total">
                {estimating
                  ? t("Считаем размер…")
                  : selectedEstimateBytes > 0
                    ? `≈ ${fileSize(selectedEstimateBytes, language)}`
                    : ""}
              </span>
            )}
            <button
              class="primary"
              type="button"
              disabled={
                busy ||
                (yummy
                  ? episodes.size === 0 || yummySourceKeys.size === 0
                  : !sourceId)
              }
              onClick={() => void enqueue()}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" />
                <path d="M7 11l5 5l5 -5" />
                <path d="M12 4l0 12" />
              </svg>
              {enqueueLabel}
            </button>
          </div>
          {!isAndroid && !yummy && tabId !== undefined && state && (
            <ProductActions
              tabId={tabId}
              pageUrl={state.page.url}
              sourceId={sourceId}
              audioIds={[...audioIds]}
              subtitleIds={[...subtitleIds]}
            />
          )}
        </section>
      )}

      {notice && <ErrorNotice message={notice} />}

      <Queue
        queue={queue}
        onCancel={(jobId) => {
          void chrome.runtime
            .sendMessage({ jobId, type: "queue:cancel" })
            .then(setQueue);
        }}
      />
    </main>
  );
}

function App() {
  const { t } = useLanguage();
  const [tab, setTab] = useState<chrome.tabs.Tab | null>();
  const initialTab = useRef<chrome.tabs.Tab>();

  useEffect(() => {
    let mounted = true;
    void chrome.tabs
      .query({ active: true, currentWindow: true })
      .then(([active]) => {
        if (!mounted) return;
        initialTab.current = active;
        setTab(active ?? null);
      })
      .catch(() => {
        if (mounted) setTab(null);
      });
    const updated = (id: number, change: chrome.tabs.OnUpdatedInfo, next: chrome.tabs.Tab) => {
      if (change.url || change.title)
        setTab((current) => current?.id === id ? next : current);
    };
    chrome.tabs.onUpdated.addListener(updated);
    return () => {
      mounted = false;
      chrome.tabs.onUpdated.removeListener(updated);
    };
  }, []);

  if (tab === undefined)
    return (
      <main class="shell">
        <Header />
        <section class="empty-state loading">
          <h1>{t("Открываем страницу")}</h1>
          <i />
        </section>
      </main>
    );
  const url = youtubeVideoUrl(tab?.url);
  const platform = platformReference(tab?.url);
  if (platform && tab?.id !== undefined)
    return (
      <PlatformPanel
        key={`${tab.id}:${platform.url}`}
        tabId={tab.id}
        reference={platform}
        title={tab.title ?? ""}
        autoStart={platform.kind === "direct" && tab === initialTab.current}
      />
    );
  return url && tab?.url && tab.id !== undefined ? (
    <YoutubePanel
      key={`${tab.id}:${url}`}
      tabId={tab.id}
      url={url}
      music={new URL(tab.url).hostname === "music.youtube.com"}
    />
  ) : (
    <UniversalApp />
  );
}

render(
  <LanguageProvider>
    <App />
  </LanguageProvider>,
  document.getElementById("app")!,
);
