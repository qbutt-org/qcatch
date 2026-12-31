import { parseRutubeVideoUrl } from "./rutube.ts";
import { platformReference, type PlatformReference } from "./platforms.ts";

export type OneClickReference = PlatformReference | { service: "rutube"; kind: "clip" };

export function oneClickReference(value: string | undefined): OneClickReference | undefined {
  if (parseRutubeVideoUrl(value)) return { service: "rutube", kind: "clip" };
  return platformReference(value);
}
