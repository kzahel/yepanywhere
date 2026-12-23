import type { LocalResourceMediaType } from "@yep-anywhere/shared";

export const IMAGE_EXTENSIONS = new Set([
  "apng",
  "avif",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "tiff",
  "tif",
  "svg",
]);

export const EXTENSIONLESS_IMAGE_CANDIDATES = [
  "svg",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
] as const;

const VIDEO_EXTENSIONS = new Set([
  "mp4",
  "webm",
  "mov",
  "avi",
  "mkv",
  "ogv",
]);

const AUDIO_EXTENSIONS = new Set([
  "wav",
  "mp3",
  "ogg",
  "oga",
  "opus",
  "m4a",
  "aac",
  "flac",
]);

export const MEDIA_EXTENSIONS = new Set([
  ...IMAGE_EXTENSIONS,
  ...VIDEO_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
]);

export function localMediaType(ext: string): LocalResourceMediaType {
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  if (AUDIO_EXTENSIONS.has(ext)) return "audio";
  return "image";
}
