import {
  type ProjectBossEntry,
  type ProjectBossMember,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useMemo, useRef } from "react";
import type { GlobalSessionsResponse } from "../api/globalSessions";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import type { SessionCollectionRecord } from "../lib/clientSummaryCollections";
import {
  reportSessionCollectionRows,
  useSessionRecordsById,
} from "../lib/clientSummaryStore";
import { useDocumentVisible } from "./useDocumentVisible";
import { useProjectBosses } from "./useProjectBosses";
import { useRetainedClientQuery } from "./useRetainedClientQuery";
import { useVersion } from "./useVersion";

const REVALIDATE_EVENTS = [
  "refresh",
  "reconnect",
  "session-catalog-updated",
] as const;
/** Ids per request, well within Node's 16 KB limit on a request's headers. */
const ROWS_PER_REQUEST = 200;
/** Not known to be active, which an age display shows as no age. */
const NEVER = new Date(0).toISOString();

/**
 * The roster alone decides that a session is listed. What the roster knows of
 * it stands in until its own row arrives.
 */
function rosterRecord(
  entry: ProjectBossEntry | ProjectBossMember,
  record: SessionCollectionRecord | undefined,
): SessionCollectionRecord {
  if (record?.provider && record.projectId && record.updatedAt) return record;
  const { sessionProjectId = entry.projectId, updatedAt = NEVER } =
    entry as Partial<ProjectBossMember>;
  return {
    observedAt: 0,
    ...record,
    id: entry.sessionId,
    projectId: record?.projectId ?? sessionProjectId,
    updatedAt: record?.updatedAt ?? updatedAt,
    title: record?.title ?? entry.title,
    customTitle: record?.customTitle ?? (entry.hasTitleOverride && entry.title),
  };
}

/** Reads the listed sessions' rows once, however old they are. */
function useRosterRows(ids: readonly string[]) {
  const { sourceKey, transport } = useCurrentSourceRuntime();
  const { version } = useVersion();
  const visible = useDocumentVisible();
  const key = useMemo(() => ({ endpoint: "session-rows", ids }), [ids]);
  const catalogIncomplete = useRef(false);
  useRetainedClientQuery({
    sourceKey,
    key,
    enabled:
      visible &&
      ids.length > 0 &&
      serverHasCapability(version, SERVER_CAPABILITIES.sessionRowsById),
    bootstrapTier: "navigation",
    revalidateOn: REVALIDATE_EVENTS,
    // Rows the server had not found yet are worth another read, and only those.
    shouldRevalidateEvent: ({ eventType }) =>
      eventType !== "session-catalog-updated" || catalogIncomplete.current,
    fetcher: () =>
      Promise.all(
        Array.from(
          { length: Math.ceil(ids.length / ROWS_PER_REQUEST) },
          (_, index) =>
            transport.fetch<GlobalSessionsResponse>(
              `/sessions?${new URLSearchParams({
                summaryMode: "retained",
                ids: ids
                  .slice(index * ROWS_PER_REQUEST)
                  .slice(0, ROWS_PER_REQUEST)
                  .join(","),
              })}`,
            ),
        ),
      ),
    applySnapshot: (pages, context) => {
      catalogIncomplete.current = pages.some(
        ({ catalog }) => catalog?.complete === false,
      );
      for (const page of pages)
        reportSessionCollectionRows(
          context.sourceKey,
          page,
          context.requestStartedAt,
        );
    },
  });
}

/** Each boss and each session under one, to that boss, with their rows. */
export function useSidebarBossRecords() {
  const { bosses, members } = useProjectBosses();
  const { bossOf, entries } = useMemo(() => {
    const bossByProject = new Map(
      bosses.map(({ projectId, sessionId }) => [projectId, sessionId]),
    );
    const entries = new Map<string, ProjectBossEntry | ProjectBossMember>();
    const bossOf = new Map<string, string>();
    for (const entry of [...bosses, ...members]) {
      const boss = bossByProject.get(entry.projectId);
      if (!boss) continue;
      entries.set(entry.sessionId, entry);
      bossOf.set(entry.sessionId, boss);
    }
    return { bossOf, entries };
  }, [bosses, members]);

  const ids = useMemo(() => [...bossOf.keys()].sort(), [bossOf]);
  useRosterRows(ids);
  const loaded = useSessionRecordsById(bossOf);
  const bossRecords = useMemo(() => {
    const byId = new Map(loaded.map((record) => [record.id, record]));
    return [...entries.values()].map((entry) =>
      rosterRecord(entry, byId.get(entry.sessionId)),
    );
  }, [entries, loaded]);

  return { bossOf, bossRecords };
}
