import { translate } from "../shared/localization.ts";
import { selectedLanguage, setBadge } from "./badge.ts";
import { ensureOffscreenDocument } from "./engine.ts";

const gifTasks = new Map<string, number>();

chrome.runtime.onMessage.addListener((message: unknown, sender) => {
  const update = message as {
    progress?: number;
    requestId?: string;
    target?: string;
    type?: string;
  };
  if (sender.id !== chrome.runtime.id || update.target !== "background") return;
  if (update.type !== "gif-progress" || !update.requestId) return;
  const tabId = gifTasks.get(update.requestId);
  const progress = Number(update.progress);
  if (!tabId || !Number.isFinite(progress)) return;

  const percentage = Math.round(Math.min(1, Math.max(0, progress)) * 100);
  void selectedLanguage().then((language) =>
    setBadge(
      tabId,
      String(percentage),
      "#7b2cbf",
      translate(language, "Конвертируем GIF: {percentage}%", { percentage }),
    ),
  );
});

export async function convertGif(url: string, tabId: number): Promise<string> {
  await setBadge(
    tabId,
    "GIF",
    "#7b2cbf",
    translate(await selectedLanguage(), "Подготавливаем GIF…"),
  );
  const requestId = crypto.randomUUID();
  gifTasks.set(requestId, tabId);

  try {
    await ensureOffscreenDocument();
    const response = (await chrome.runtime.sendMessage({
      requestId,
      target: "offscreen",
      type: "convert-gif",
      url,
    })) as { error?: string; ok?: boolean; url?: string } | undefined;
    if (response?.ok && typeof response.url === "string") return response.url;
    throw new Error(response?.error ?? "The converter returned no file.");
  } catch {
    throw new Error("Не удалось преобразовать зацикленное видео в GIF.");
  } finally {
    gifTasks.delete(requestId);
  }
}
