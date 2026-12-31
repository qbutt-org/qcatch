import { selectedLanguage, setBadge } from "./badge.ts";
import type { QueueItem } from "../shared/types.ts";
import { oneClickReference, type OneClickReference } from "../shared/one-click.ts";
import { parseRutubeVideoUrl } from "../shared/rutube.ts";
import { prepareRutubeJob } from "./rutube.ts";
import { enqueueDownloads } from "./engine.ts";
import { readQueue } from "./queue.ts";
import { runPlatform } from "./platforms.ts";
import {
  errorTranslation,
  translate,
  type Message,
} from "../shared/localization.ts";

const activeTabs = new Set<number>();

export function actionsBusy(): boolean {
  return activeTabs.size > 0;
}

chrome.action.onClicked.addListener((tab) => {
  const reference = oneClickReference(tab.url);
  if (reference) void downloadFromTab(tab, reference);
  else void openUniversalPopup(tab);
});

function actionTitle(reference: OneClickReference): Message {
  if (reference.service === "rutube") return "Скачать текущее видео Rutube";
  if (reference.service === "vk") return "Скачать текущее видео VK";
  if (reference.kind === "live") return "Открыть эфир в qplay";
  if (reference.kind === "track") return "Скачать трек";
  return "Скачать медиа текущего поста";
}

async function updateActionPresentation(tab: chrome.tabs.Tab): Promise<void> {
  if (tab.id === undefined) return;
  const reference = oneClickReference(tab.url);
  const language = await selectedLanguage();
  await Promise.all([
    chrome.action.setPopup({
      popup: reference ? "" : "popup/index.html",
      tabId: tab.id,
    }),
    chrome.action.setTitle({
      tabId: tab.id,
      title: reference ? translate(language, actionTitle(reference)) : "qcatch",
    }),
    ...(reference
      ? [chrome.action.setBadgeText({ tabId: tab.id, text: "" })]
      : []),
  ]);
  if (reference?.service === "rutube") {
    const item = await activeRutubeDownload(tab);
    if (item) await showRutubeDownloadProgress(item);
  }
}

async function activeRutubeDownload(
  tab: chrome.tabs.Tab,
): Promise<QueueItem | undefined> {
  const videoId = parseRutubeVideoUrl(tab.url);
  if (!videoId) return undefined;
  return (await readQueue()).items.find(
    (item) =>
      item.job.player === "Rutube" &&
      item.job.tabId === tab.id &&
      parseRutubeVideoUrl(item.job.pageUrl) === videoId &&
      !["canceled", "completed", "failed"].includes(item.status),
  );
}

export async function showRutubeDownloadProgress(
  item: QueueItem,
): Promise<void> {
  if (item.job.player !== "Rutube") return;
  const percentage = Math.min(99, Math.floor(item.progress * 100));
  const language = await selectedLanguage();
  const t = (message: Message) => translate(language, message, { percentage });
  const presentation = {
    canceled: {
      color: "#777777",
      text: "—",
      title: t("Загрузка видео Rutube отменена"),
    },
    completed: {
      color: "#16833b",
      text: "✓",
      title: t("Видео Rutube скачано"),
    },
    downloading: {
      color: "#1677ff",
      text: `${percentage}%`,
      title: t("Загрузка видео Rutube: {percentage}%"),
    },
    failed: {
      color: "#c62828",
      text: "!",
      title: item.error
        ? errorTranslation(language, item.error).message
        : t(
            "Не удалось скачать видео Rutube. Обновите страницу и повторите загрузку.",
          ),
    },
    preparing: {
      color: "#1677ff",
      text: "…",
      title: t("Подготавливаем видео Rutube…"),
    },
    queued: {
      color: "#1677ff",
      text: "…",
      title: t("Видео Rutube в очереди загрузки"),
    },
    saving: {
      color: "#1677ff",
      text: "99%",
      title: t("Сохраняем видео Rutube…"),
    },
  };
  const badge = presentation[item.status];
  if (item.status === "failed")
    await notify(t("Не удалось скачать видео Rutube"), badge.title).catch(
      () => undefined,
    );
  const tab = await chrome.tabs.get(item.job.tabId).catch(() => undefined);
  if (
    tab &&
    parseRutubeVideoUrl(tab.url) === parseRutubeVideoUrl(item.job.pageUrl)
  ) {
    await setBadge(item.job.tabId, badge.text, badge.color, badge.title);
  }
}

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === "loading")
    void updateActionPresentation(tab);
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void chrome.tabs
    .get(tabId)
    .then(updateActionPresentation)
    .catch(() => undefined);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.language) {
    void chrome.tabs
      .query({})
      .then((tabs) => Promise.allSettled(tabs.map(updateActionPresentation)));
  }
});

void chrome.tabs
  .query({})
  .then((tabs) => Promise.allSettled(tabs.map(updateActionPresentation)));

async function openUniversalPopup(tab: chrome.tabs.Tab): Promise<void> {
  if (tab.id === undefined) return;

  try {
    await Promise.all([
      chrome.action.setBadgeText({ tabId: tab.id, text: "" }),
      chrome.action.setPopup({ popup: "popup/index.html", tabId: tab.id }),
      chrome.action.setTitle({ tabId: tab.id, title: "qcatch" }),
    ]);
    await chrome.action.openPopup({ windowId: tab.windowId });
  } catch {
    const message = translate(
      await selectedLanguage(),
      "Не удалось открыть qcatch. Нажмите иконку ещё раз.",
    );
    await Promise.allSettled([
      setBadge(tab.id, "!", "#c62828", message),
      notify("qcatch", message),
    ]);
  }
}

async function downloadFromTab(tab: chrome.tabs.Tab, reference: OneClickReference): Promise<void> {
  if (tab.id === undefined || activeTabs.has(tab.id)) return;
  const showPopup = reference.service !== "rutube" && reference.kind !== "direct";
  const language = await selectedLanguage();
  activeTabs.add(tab.id);

  try {
    const current = reference.service === "rutube" ? await activeRutubeDownload(tab) : undefined;
    if (current) {
      await showRutubeDownloadProgress(current);
      return;
    }
    await setBadge(tab.id, "…", "#1677ff", translate(language, "Ищем медиа…"));
    if (reference.service === "rutube") {
      const job = await prepareRutubeJob(tab);
      await showRutubeDownloadProgress({ job, progress: 0, status: "queued" });
      await enqueueDownloads([job]);
      return;
    }
    const result = await runPlatform(tab);
    if (result.failure)
      await notify(
        translate(language, "Часть медиа не скачалась"),
        `${translate(language, "Запущено {count} из {total}.", { count: result.downloads ?? 0, total: result.total ?? 0 })} ${errorTranslation(language, result.failure).message}`,
      );
    await setBadge(
      tab.id,
      result.opened ? "▶" : result.job ? "…" : String(result.downloads ?? 0),
      "#16833b",
      translate(
        language,
        result.opened
          ? "Эфир открыт в qplay"
          : result.job
            ? "В очереди"
            : "Запущено загрузок: {count}",
        { count: result.downloads ?? 0 },
      ),
    );
  } catch (error) {
    const detail =
      error instanceof Error
        ? error.message
        : "Не удалось скачать медиа с этой страницы.";
    const message = errorTranslation(language, detail).message;
    await Promise.allSettled([
      setBadge(tab.id, "!", "#c62828", message),
      notify("qcatch", message),
    ]);
  } finally {
    activeTabs.delete(tab.id);
  }
  if (showPopup) await openUniversalPopup(tab);
}

async function notify(title: string, message: string): Promise<void> {
  await chrome.notifications.create({
    iconUrl: "icons/icon-128.png",
    message,
    title,
    type: "basic",
  });
}
