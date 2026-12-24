import type { ClientSummarySourceKey } from "./clientSummarySourceKey";

export const SESSION_DRAFT_KEY_PREFIX = "draft-message-";
export const LOCAL_CLIENT_SUMMARY_SOURCE_VALUE = "local";
const SOURCE_DRAFT_KEY_PREFIX = "draft-message:";
export const SOURCE_DRAFT_INDEX_KEY_PREFIX = "draft-index-message:";
export const SOURCE_DRAFT_PRESENCE_KEY_PREFIX = "draft-presence-message:";

export interface SessionDraftReference {
  sourceKey: ClientSummarySourceKey;
  sessionId: string;
}

export function encodeKeyPart(value: string): string {
  return encodeURIComponent(value);
}

export function createSessionDraftStorageKey({
  sourceKey,
  sessionId,
}: SessionDraftReference): string {
  if (sourceKey === LOCAL_CLIENT_SUMMARY_SOURCE_VALUE) {
    return `${SESSION_DRAFT_KEY_PREFIX}${sessionId}`;
  }

  return `${SOURCE_DRAFT_KEY_PREFIX}${encodeKeyPart(sourceKey)}:${encodeKeyPart(
    sessionId,
  )}`;
}

export function createSessionDraftIndexKey(
  sourceKey: ClientSummarySourceKey,
): string {
  return `${SOURCE_DRAFT_INDEX_KEY_PREFIX}${encodeKeyPart(sourceKey)}`;
}

export function createSessionDraftPresenceKey({
  sourceKey,
  sessionId,
}: SessionDraftReference): string {
  return `${SOURCE_DRAFT_PRESENCE_KEY_PREFIX}${encodeKeyPart(
    sourceKey,
  )}:${encodeKeyPart(sessionId)}`;
}

export function isSessionDraftStorageKey(
  key: string | null | undefined,
): boolean {
  if (!key || key.startsWith(SOURCE_DRAFT_INDEX_KEY_PREFIX)) {
    return false;
  }

  return !!(
    key.startsWith(SOURCE_DRAFT_PRESENCE_KEY_PREFIX) ||
    key.startsWith(SESSION_DRAFT_KEY_PREFIX) ||
    key.startsWith(SOURCE_DRAFT_KEY_PREFIX)
  );
}
