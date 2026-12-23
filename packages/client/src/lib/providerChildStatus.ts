import type {
  ProviderChildSessionSummary,
  SessionLivenessSnapshot,
} from "@yep-anywhere/shared";
import type { ProviderChildStatus } from "@yep-anywhere/shared/provider-child-status";

/** How long an unknown child counts as active after its last activity. */
const RECENTLY_ACTIVE_MS = 3 * 60 * 1000;

/** `finished`: no longer running, without a reported outcome. */
export type ProviderChildDisplayStatus = ProviderChildStatus | "finished";

/** The parent turn that an unknown child is judged against. */
export interface ProviderChildTurn {
  inTurn: boolean;
  /** Server time the turn began; absent when unknown. */
  startedAt?: string;
}

/**
 * Whether the server reported this snapshot. The stream client also builds
 * one from its own stream activity, which proves nothing about children.
 */
export function isReportedLiveness(
  liveness: SessionLivenessSnapshot | null | undefined,
): liveness is SessionLivenessSnapshot {
  return Boolean(liveness?.evidence.includes(`state:${liveness.state}`));
}

/**
 * The parent's current turn. A turn resumed by an approval keeps its children
 * from before the pause, so its last state change is not used as its start.
 */
export function providerChildTurn(
  activity: string | null | undefined,
  liveness?: SessionLivenessSnapshot | null,
): ProviderChildTurn {
  if (activity === "waiting-input") return { inTurn: true };
  if (activity !== "in-turn") return { inTurn: false };
  if (!isReportedLiveness(liveness)) return { inTurn: true };
  if (liveness.state === "idle" || liveness.state === "terminated")
    return { inTurn: false };
  return liveness.state === "in-turn" &&
    liveness.lastWakeReason?.fromState !== "waiting-input"
    ? { inTurn: true, startedAt: liveness.lastStateChangeAt }
    : { inTurn: true };
}

/** When an unknown child stops counting as active without new activity. */
export function providerChildActivityDeadline(
  child: Pick<ProviderChildSessionSummary, "updatedAt">,
): number {
  return Date.parse(child.updatedAt) + RECENTLY_ACTIVE_MS;
}

/**
 * The one decision every surface shows. A provider report stands as it is.
 * Without one the child is unknown and counts as running while its parent is
 * in turn and it was active in the last three minutes of that turn, so a
 * later turn does not revive an earlier turn's children. See "Status
 * contract" in topics/provider-child-sessions.md.
 */
export function providerChildDisplayStatus(
  child: Pick<ProviderChildSessionSummary, "status" | "settled" | "updatedAt">,
  turn: ProviderChildTurn,
  nowMs: number,
): ProviderChildDisplayStatus {
  if (child.status) return child.status;
  if (child.settled || !turn.inTurn) return "finished";
  const beforeTurn =
    turn.startedAt !== undefined &&
    Date.parse(child.updatedAt) < Date.parse(turn.startedAt);
  return !beforeTurn && nowMs < providerChildActivityDeadline(child)
    ? "running"
    : "finished";
}
