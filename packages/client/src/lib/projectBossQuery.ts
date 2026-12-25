import type { ProjectBossRoster } from "@yep-anywhere/shared";
import {
  type ClientQueryRequestContext,
  createClientQueryKey,
  invalidateClientQuery,
} from "./clientQueryController";
import type { ClientSummarySourceKey } from "./clientSummarySourceKey";
import { getSourceRuntimeRegistry } from "./sourceRuntime";

/** One read of each server's bosses, shared by every surface that shows them. */
export const PROJECT_BOSS_QUERY_KEY = createClientQueryKey({
  endpoint: "project-bosses",
});

export const NO_PROJECT_BOSSES: ProjectBossRoster = {
  enabled: false,
  bosses: [],
  members: [],
};

const rosters = new Map<
  ClientSummarySourceKey,
  { roster: ProjectBossRoster; observedAt: number }
>();
const listeners = new Set<() => void>();

export function subscribeProjectBosses(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getProjectBossRoster(
  sourceKey: ClientSummarySourceKey,
): ProjectBossRoster | undefined {
  return rosters.get(sourceKey)?.roster;
}

function accept(
  sourceKey: ClientSummarySourceKey,
  roster: ProjectBossRoster,
  observedAt: number,
): void {
  const current = rosters.get(sourceKey);
  if (current && current.observedAt > observedAt) return;
  // An equal reply keeps the roster it had, so nothing renders for it.
  const same =
    current && JSON.stringify(current.roster) === JSON.stringify(roster);
  rosters.set(sourceKey, {
    roster: same ? current.roster : roster,
    observedAt,
  });
  if (same) return;
  for (const listener of [...listeners]) listener();
}

const transportFor = (sourceKey: ClientSummarySourceKey) =>
  getSourceRuntimeRegistry().getOrCreateSourceRuntime(sourceKey).transport;

export function fetchProjectBosses(context: ClientQueryRequestContext) {
  return transportFor(context.sourceKey).fetch<ProjectBossRoster>(
    "/project-bosses",
  );
}

export function applyProjectBosses(
  roster: ProjectBossRoster,
  context: ClientQueryRequestContext,
): void {
  accept(context.sourceKey, roster, context.requestStartedAt);
}

/** Changes one session's part; the reply is the whole roster after it. */
async function change(
  sourceKey: ClientSummarySourceKey,
  sessionId: string,
  init: { method: "PUT" | "DELETE"; body?: string },
): Promise<void> {
  // Dated by its start, like a read: a late reply must not undo a newer one.
  const startedAt = Date.now();
  const roster = await transportFor(sourceKey).fetch<ProjectBossRoster>(
    `/sessions/${encodeURIComponent(sessionId)}/project-boss`,
    init,
  );
  // A read that began before this change must not put the old roster back.
  invalidateClientQuery(sourceKey, PROJECT_BOSS_QUERY_KEY);
  accept(sourceKey, roster, startedAt);
}

export const makeProjectBoss = (
  sourceKey: ClientSummarySourceKey,
  sessionId: string,
) =>
  change(sourceKey, sessionId, {
    method: "PUT",
    body: JSON.stringify({ role: "boss" }),
  });

export const addToProjectBoss = (
  sourceKey: ClientSummarySourceKey,
  sessionId: string,
  projectId: string,
) =>
  change(sourceKey, sessionId, {
    method: "PUT",
    body: JSON.stringify({ role: "member", projectId }),
  });

/** Stops a boss, or takes a session off its roster. */
export const endProjectBossPart = (
  sourceKey: ClientSummarySourceKey,
  sessionId: string,
) => change(sourceKey, sessionId, { method: "DELETE" });
