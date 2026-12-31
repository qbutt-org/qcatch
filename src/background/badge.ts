import { browserLanguage, type Language } from "../shared/localization.ts";

export async function selectedLanguage(): Promise<Language> {
  const { language } = await chrome.storage.local.get("language");
  return language === "ru" || language === "en"
    ? language
    : browserLanguage(navigator.languages);
}

export async function setBadge(
  tabId: number,
  text: string,
  color: string,
  title: string,
): Promise<void> {
  await Promise.all([
    chrome.action.setBadgeText({ tabId, text }),
    chrome.action.setBadgeBackgroundColor({ tabId, color }),
    chrome.action.setTitle({ tabId, title }),
  ]);
}
