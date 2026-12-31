import type { PlatformReference } from "../shared/platforms.ts";
import { parseTwitterPostUrl } from "../shared/twitter-page.ts";
import type { TwitterMedia } from "../shared/twitter-media.ts";
import { fetchTwitterMedia } from "../twitter/twitter.js";
import { readTabState } from "./state.ts";

type PlayerSource = { mediaPermalink: string; progressiveSrc: string };

// X uses a blob URL on <video>. Read the public MP4 associated with that
// player in the page, including when the extension missed the initial request.
function readPlayers(pageUrl: string, tweetId: string): PlayerSource[] {
  if (location.href !== pageUrl) return [];
  const sources: PlayerSource[] = [];
  for (const video of document.querySelectorAll("article video")) {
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
        sources.push({ mediaPermalink: player.mediaPermalink, progressiveSrc: player.progressiveSrc });
      }
      break;
    }
  }
  return sources;
}

export async function twitterDownloads(tabId: number, reference: PlatformReference) {
  const { twitter } = await readTabState(tabId);
  if (twitter?.tweetId === reference.id) return fetchTwitterMedia(reference.url, twitter);

  const [frame] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: readPlayers,
    args: [reference.url, reference.id],
  });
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
    if (!url) return fetchTwitterMedia(reference.url);
    media.push({ type: "video", variants: [{ url }] });
  }
  return fetchTwitterMedia(reference.url, media.length ? { tweetId: reference.id, media } : undefined);
}
