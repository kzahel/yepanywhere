import { createClientQueryKey } from "./clientQueryController";

/** The source-scoped `/inbox` query every Inbox reader shares. */
export const INBOX_QUERY_KEY = createClientQueryKey({
  endpoint: "inbox",
});

/**
 * The Inbox including sessions hidden by their Inbox visibility, owned apart
 * from `INBOX_QUERY_KEY` so the default Inbox stays live while Show hidden is
 * on. Only for servers advertising `session-labels`.
 */
export const INBOX_HIDDEN_QUERY_KEY = createClientQueryKey({
  endpoint: "inbox",
  includeHidden: true,
});

/** Live collection-updates path for the retained Inbox. */
export const INBOX_COLLECTION_UPDATES_PATH = "/inbox?summaryMode=retained";

/**
 * The retained Inbox including sessions hidden by their Inbox visibility. One
 * spelling, matching `getInbox`, so every subscriber shares one live query.
 * Only for servers advertising `session-labels`.
 */
export const INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH =
  "/inbox?summaryMode=retained&includeHidden=1";

/** COLLECTION_UPDATES_LEGACY_FALLBACK: activity that may move Inbox tiers. */
export const INBOX_REVALIDATE_EVENTS = [
  "refresh",
  "reconnect",
  "process-state-changed",
  "session-provider-phase-changed",
  "provider-runtime-status-changed",
  "session-status-changed",
  "session-seen",
  "session-created",
  "session-metadata-changed",
  "session-updated",
  "session-catalog-updated",
  "project-queue-changed",
] as const;
