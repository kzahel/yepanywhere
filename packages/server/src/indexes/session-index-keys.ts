import type { UrlProjectId } from "@yep-anywhere/shared";
import type { ISessionReader } from "../sessions/types.js";
import type { SessionIndexListOptions } from "./types.js";

export function getScopeKey(
  sessionDir: string,
  reader?: ISessionReader,
): string {
  return reader?.getIndexScopeKey?.(sessionDir) ?? sessionDir;
}

export function getScopedLoadKey(
  sessionDir: string,
  projectId: UrlProjectId,
  reader?: ISessionReader,
  options?: SessionIndexListOptions,
): string {
  return `${getScopeKey(sessionDir, reader)}::${projectId}::activeAfter=${options?.activeAfterMs ?? "all"}`;
}

export function getValidationKey(
  sessionDir: string,
  reader?: ISessionReader,
  options?: SessionIndexListOptions,
): string {
  return `${getScopeKey(sessionDir, reader)}::activeAfter=${options?.activeAfterMs ?? "all"}`;
}

export function getScopeKeyFromKnownKey(key: string): string {
  const marker = "::activeAfter=";
  const markerIndex = key.lastIndexOf(marker);
  return markerIndex === -1 ? key : key.slice(0, markerIndex);
}

export function getTitleLoadKey(
  sessionDir: string,
  projectId: UrlProjectId,
  sessionId: string,
  reader?: ISessionReader,
): string {
  return `${getScopeKey(sessionDir, reader)}::${projectId}::${sessionId}`;
}
