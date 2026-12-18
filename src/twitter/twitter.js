/*
 * Twitter/X extraction logic is adapted from cobalt:
 * https://github.com/imputnet/cobalt/blob/a636575b09de1fc55d9b8cd98cac88f5f2f16b42/api/src/processing/services/twitter.js
 *
 * cobalt is Copyright (C) 2024 imput and licensed under AGPL-3.0.
 * This browser-oriented port is distributed under the same license.
 */

import { parseTwitterPostUrl } from "../shared/twitter-page.ts";
import { twitterMediaFromTweet } from "../shared/twitter-media.ts";

const SYNDICATION_URL = "https://cdn.syndication.twimg.com/tweet-result";

async function fetchEmbeddedMedia(id) {
  const url = new URL(SYNDICATION_URL);
  url.searchParams.set("id", id);
  url.searchParams.set("token", syndicationToken(id));

  try {
    const response = await fetch(url, { credentials: "omit" });
    if (!response.ok) return [];
    const tweet = await response.json();
    return tweet.id_str === id ? twitterMediaFromTweet(tweet) : [];
  } catch {
    throw new Error("Не удалось получить данные поста от Twitter/X.");
  }
}

export async function fetchTwitterMedia(rawUrl, capture) {
  const reference = parseTwitterPostUrl(rawUrl);
  if (!reference) {
    throw new Error("Откройте конкретный пост Twitter/X и нажмите иконку ещё раз.");
  }

  const { id, index } = reference;
  const media = capture?.tweetId === id ? capture.media : await fetchEmbeddedMedia(id);
  if (media.length === 0) {
    throw new Error("В посте нет доступных медиа или он недоступен без авторизации.");
  }

  const selectedMedia = index === undefined ? media : [media[index]];
  if (selectedMedia.some((item) => item === undefined)) {
    throw new Error("В ссылке указан номер медиа, которого нет в посте.");
  }

  const downloads = selectedMedia
    .map((item, mediaIndex) => toDownload(item, id, index === undefined && media.length > 1, mediaIndex))
    .filter(Boolean);

  if (downloads.length === 0) {
    throw new Error("В посте не найден MP4-вариант видео.");
  }

  return downloads;
}

function syndicationToken(tweetId) {
  return ((Number(tweetId) / 1e15) * Math.PI)
    .toString(36)
    .replace(/(0+|\.)/g, "");
}

function toDownload(media, tweetId, includeIndex, mediaIndex) {
  const suffix = includeIndex ? `_${mediaIndex + 1}` : "";

  if (media?.type === "photo" && media.mediaUrl) {
    const url = new URL(media.mediaUrl);
    url.searchParams.set("name", "4096x4096");
    const extension = fileExtension(url, "jpg");

    return {
      type: "photo",
      url: url.toString(),
      filename: `twitter_${tweetId}${suffix}.${extension}`,
    };
  }

  const variants = media?.variants;
  if (!Array.isArray(variants)) {
    return undefined;
  }

  const bestVariant = variants
    .reduce(
      (best, variant) =>
        Number(variant.bitrate ?? 0) > Number(best?.bitrate ?? -1)
          ? variant
          : best,
      undefined,
    );

  if (!bestVariant) {
    return undefined;
  }

  const url = new URL(bestVariant.url);
  url.searchParams.delete("tag");
  const isGif = media.type === "animated_gif";

  return {
    type: isGif ? "gif" : "video",
    ...(isGif ? { convertToGif: true } : {}),
    url: url.toString(),
    filename: `twitter_${tweetId}${suffix}.${isGif ? "gif" : "mp4"}`,
  };
}

function fileExtension(url, fallback) {
  const match = url.pathname.match(/\.([a-z0-9]{2,5})$/i);
  return match?.[1]?.toLowerCase() ?? fallback;
}
