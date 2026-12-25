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
  asOf: 0,
};

const rosters = new Map<ClientSummarySourceKey, ProjectBossRoster>();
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
  return rosters.get(sourceKey);
}

function accept(
  sourceKey: ClientSummarySourceKey,
  roster: ProjectBossRoster,
): void {
  const current = rosters.get(sourceKey);
  // Replies can arrive out of order; the server says which state is newer.
  if (current && current.asOf > roster.asOf) return;
  // Nothing renders for a reply that changes nothing.
  if (
    current &&
    JSON.stringify({ ...current, asOf: roster.asOf }) === JSON.stringify(roster)
  ) {
    current.asOf = roster.asOf;
    return;
  }
  rosters.set(sourceKey, roster);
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
  accept(context.sourceKey, roster);
}

/** Changes one session's part; the reply is the whole roster after it. */
async function change(
  sourceKey: ClientSummarySourceKey,
  sessionId: string,
  init: { method: "PUT" | "DELETE"; body?: string },
): Promise<void> {
  const roster = await transportFor(sourceKey).fetch<ProjectBossRoster>(
    `/sessions/${encodeURIComponent(sessionId)}/project-boss`,
    init,
  );
  invalidateClientQuery(sourceKey, PROJECT_BOSS_QUERY_KEY);
  accept(sourceKey, roster);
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
