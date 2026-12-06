import { createClientQueryKey } from "./clientQueryController";

/** The source-scoped `/inbox` query every Inbox reader shares. */
export const INBOX_QUERY_KEY = createClientQueryKey({
  endpoint: "inbox",
});

/** Live collection-updates path for the retained Inbox. */
export const INBOX_COLLECTION_UPDATES_PATH = "/inbox?summaryMode=retained";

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
