import {
  type ProjectBossRoster,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useSyncExternalStore } from "react";
import type {
  SessionMetadataChangedEvent,
  SessionUpdatedEvent,
} from "../lib/activityBus";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import {
  applyProjectBosses,
  fetchProjectBosses,
  getProjectBossRoster,
  NO_PROJECT_BOSSES,
  PROJECT_BOSS_QUERY_KEY,
  subscribeProjectBosses,
} from "../lib/projectBossQuery";
import { isLimitedPrincipal, useActingPrincipal } from "./useActingPrincipal";
import {
  type RetainedClientQueryEvent,
  useRetainedClientQuery,
} from "./useRetainedClientQuery";
import { useServerSettings } from "./useServerSettings";
import { useVersion } from "./useVersion";

const REVALIDATE_EVENTS = [
  "refresh",
  "reconnect",
  "session-metadata-changed",
  "session-updated",
] as const;

/**
 * A changed relation alters the roster, and so can any archive or restore. A
 * new title does for a session on it.
 */
function changesRoster(
  { eventType, data }: RetainedClientQueryEvent,
  roster: ProjectBossRoster | undefined,
) {
  if (
    eventType !== "session-metadata-changed" &&
    eventType !== "session-updated"
  )
    return true;
  const event = data as SessionMetadataChangedEvent | SessionUpdatedEvent;
  if (
    event.type === "session-metadata-changed" &&
    (event.projectBoss !== undefined || event.archived !== undefined)
  )
    return true;
  if (event.title === undefined) return false;
  if (!roster) return true;
  return [...roster.bosses, ...roster.members].some(
    ({ sessionId, title, hasTitleOverride }) =>
      sessionId === event.sessionId &&
      (event.type !== "session-updated" ||
        (!hasTitleOverride && title !== event.title)),
  );
}

/**
 * This server's boss sessions and the sessions under them
 * (topics/project-boss.md). Empty until known, and always empty where the
 * feature is off, the server is older, or the reader is a limited user.
 */
export function useProjectBosses(): ProjectBossRoster {
  const sourceKey = useClientSummarySourceKey();
  const { version } = useVersion();
  const { settings } = useServerSettings();
  const { principal, resolved } = useActingPrincipal();
  const enabled =
    settings?.projectBoss?.enabled === true &&
    serverHasCapability(version, SERVER_CAPABILITIES.projectBoss) &&
    resolved &&
    !isLimitedPrincipal(principal);
  const roster = useSyncExternalStore(
    subscribeProjectBosses,
    () => getProjectBossRoster(sourceKey),
    () => undefined,
  );
  useRetainedClientQuery({
    sourceKey,
    key: PROJECT_BOSS_QUERY_KEY,
    enabled,
    hasData: roster !== undefined,
    revalidateOn: REVALIDATE_EVENTS,
    shouldRevalidateEvent: (event) => changesRoster(event, roster),
    fetcher: fetchProjectBosses,
    applySnapshot: applyProjectBosses,
  });
  return enabled && roster ? roster : NO_PROJECT_BOSSES;
}
