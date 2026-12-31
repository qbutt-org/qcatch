import type { PlatformReference } from "../shared/platforms.ts";
import { parseTwitterPostUrl } from "../shared/twitter-page.ts";
import type { TwitterCapture, TwitterMedia } from "../shared/twitter-media.ts";
import { fetchTwitterMedia } from "../twitter/twitter.js";
import { readTabState } from "./state.ts";

type PlayerSource = { mediaPermalink: string; progressiveSrc: string };

// X uses a blob URL on <video>. Read the public MP4 associated with that
// player in the page, including when the extension missed the initial request.
async function readPlayers(pageUrl: string, tweetId: string): Promise<PlayerSource[]> {
  function sourceFor(video: Element): PlayerSource | undefined {
    for (let node = video.parentElement; node && node.tagName !== "ARTICLE"; node = node.parentElement) {
      const key = Object.keys(node).find(name => name.startsWith("__reactProps$"));
      if (!key) continue;
      const children = Reflect.get(node, key)?.children;
      const elements = Array.isArray(children) ? children : [children];
      const player = elements.find(child => child?.props?.progressiveSrc)?.props;
      if (!player) continue;

      // For reused videos the permalink points to the original author.
      if (player.content?.tweetId === tweetId && typeof player.mediaPermalink === "string"
          && typeof player.progressiveSrc === "string") {
        return { mediaPermalink: player.mediaPermalink, progressiveSrc: player.progressiveSrc };
      }
      break;
    }
  }

  // X can show the new URL before the post or its player is ready.
  const deadline = performance.now() + 6_000;
  while (location.href === pageUrl) {
    const sources: PlayerSource[] = [];
    for (const video of document.querySelectorAll("article video")) {
      const source = sourceFor(video);
      if (source) sources.push(source);
    }
    if (sources.length || performance.now() >= deadline) return sources;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return [];
}

async function capturePost(tabId: number, reference: PlatformReference): Promise<TwitterCapture | undefined> {
  const { twitter } = await readTabState(tabId);
  if (twitter?.tweetId === reference.id) return twitter;

  const [frame] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: readPlayers,
    args: [reference.url, reference.id],
  });

  // The full response can arrive while the player loads. It includes all
  // attachments, including photos and animated GIFs.
  const latest = await readTabState(tabId);
  if (latest.twitter?.tweetId === reference.id) return latest.twitter;

  const videos = new Map<number, string>();
  for (const source of frame?.result ?? []) {
    const index = parseTwitterPostUrl(source.mediaPermalink)?.index;
    if (index === undefined) continue;
    if (!/^https:\/\/video\.twimg\.com\/[^?#]+\.mp4(?:[?#]|$)/i.test(source.progressiveSrc)) continue;
    videos.set(index, source.progressiveSrc);
  }
  const media: TwitterMedia[] = [];
  for (let index = 0; index < videos.size; index++) {
    const url = videos.get(index);
    if (!url) return undefined;
    media.push({ type: "video", variants: [{ url }] });
  }
  return media.length ? { tweetId: reference.id, media } : undefined;
}

export async function twitterDownloads(tabId: number, reference: PlatformReference) {
  const capture = await capturePost(tabId, reference);
  const downloads = await fetchTwitterMedia(reference.url, capture);
  const current = await chrome.tabs.get(tabId);
  if (parseTwitterPostUrl(current.url)?.id !== reference.id) {
    throw new Error("Страница изменилась. Откройте медиа снова и повторите.");
  }
  return downloads;
}
