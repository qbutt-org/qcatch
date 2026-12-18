import type { TwitterCapture } from "../shared/twitter-media.ts";
import type { MediaDownload } from "../shared/types.ts";

export function fetchTwitterMedia(rawUrl: string, capture?: TwitterCapture): Promise<MediaDownload[]>;
