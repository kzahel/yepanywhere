import type {
  ProviderName,
  SessionActiveWorkKind,
  SessionLivenessDerivedStatus,
  SessionLivenessProbeStatus,
  SessionLivenessSnapshot,
  SessionProviderRetentionSnapshot,
  SessionWakeReasonSnapshot,
} from "@yep-anywhere/shared";
import type { ProviderRetentionSnapshot } from "../sdk/types.js";

export type LivenessProcessState =
  | { type: "in-turn" }
  | { type: "idle"; since: Date }
  | { type: "waiting-input" }
  | { type: "terminated"; reason: string };

export interface BuildSessionLivenessSnapshotInput {
  provider: ProviderName;
  state: LivenessProcessState;
  startedAt: Date;
  lastStateChangeAt: Date;
  lastProviderMessageAt: Date | null;
  lastRawProviderEventAt?: Date | null;
  lastRawProviderEventSource?: string | null;
  lastLivenessProbe: LivenessProbeResult | null;
  processAlive?: boolean;
  providerRetention?: ProviderRetentionSnapshot;
  lastWakeReason?: SessionWakeReasonSnapshot | null;
  queueDepth: number;
  deferredQueueDepth: number;
  now?: Date;
  longSilenceThresholdMs?: number;
}

export interface LivenessProbeResult {
  checkedAt: Date;
  status: SessionLivenessProbeStatus;
  source: string;
  detail?: string;
}

const DEFAULT_LONG_SILENCE_THRESHOLD_MS = 5 * 60 * 1000;

function isoOrNull(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

function elapsedMs(now: Date, then: Date | null | undefined): number | null {
  return then ? Math.max(0, now.getTime() - then.getTime()) : null;
}

function serializeProviderRetention(
  snapshot: ProviderRetentionSnapshot | undefined,
): SessionProviderRetentionSnapshot | undefined {
  if (!snapshot) {
    return undefined;
  }
  return {
    retained: snapshot.retained,
    reasons: snapshot.reasons,
    ...(snapshot.backgroundTaskCount !== undefined
      ? { backgroundTaskCount: snapshot.backgroundTaskCount }
      : {}),
    ...(snapshot.sessionCronCount !== undefined
      ? { sessionCronCount: snapshot.sessionCronCount }
      : {}),
    ...(snapshot.liveTaskCount !== undefined
      ? { liveTaskCount: snapshot.liveTaskCount }
      : {}),
    ...(snapshot.lastUpdatedAt !== undefined
      ? { lastUpdatedAt: isoOrNull(snapshot.lastUpdatedAt) }
      : {}),
    ...(snapshot.backgroundWork?.length
      ? { backgroundWork: snapshot.backgroundWork }
      : {}),
    ...(snapshot.foregroundWaits?.length
      ? { foregroundWaits: snapshot.foregroundWaits }
      : {}),
    ...(snapshot.subagents?.length ? { subagents: snapshot.subagents } : {}),
  };
}

/** The snapshot fields judged from process state, probe and retention. */
interface DerivedLiveness {
  derivedStatus: SessionLivenessDerivedStatus;
  activeWorkKind: SessionActiveWorkKind;
  /** The rule that decided, when it leaves a trace of its own. */
  evidence?: string;
  lastVerifiedProgressAt: Date | null;
  lastVerifiedIdleAt?: Date;
}

interface LivenessFacts {
  provider: ProviderName;
  providerRetention: ProviderRetentionSnapshot | undefined;
  processAlive: boolean | undefined;
  lastProviderMessageAt: Date | null;
  /** Age of the last provider message, else of the last state change. */
  activeSilenceMs: number;
  /** Status of the last probe, when it is recent and postdates this state. */
  currentProbeStatus: SessionLivenessProbeStatus | undefined;
  now: Date;
  longSilenceThresholdMs: number;
}

function deriveIdleLiveness(
  since: Date,
  {
    provider,
    providerRetention,
    lastProviderMessageAt,
    currentProbeStatus,
    now,
    longSilenceThresholdMs,
  }: LivenessFacts,
): DerivedLiveness {
  const detachedReply = providerRetention?.detachedReply;
  if (detachedReply?.status === "progressing") {
    const lastVerifiedProgressAt =
      !lastProviderMessageAt || detachedReply.at > lastProviderMessageAt
        ? detachedReply.at
        : lastProviderMessageAt;
    return {
      derivedStatus:
        now.getTime() - lastVerifiedProgressAt.getTime() <
        longSilenceThresholdMs
          ? "verified-progressing"
          : "long-silent-unverified",
      activeWorkKind: "agent-turn",
      evidence: "provider-detached-reply",
      lastVerifiedProgressAt,
    };
  }
  if (detachedReply?.status === "unverified") {
    return {
      derivedStatus:
        now.getTime() - detachedReply.at.getTime() < longSilenceThresholdMs
          ? "recently-active-unverified"
          : "long-silent-unverified",
      activeWorkKind: "agent-turn",
      evidence: "provider-detached-reply-unverified",
      lastVerifiedProgressAt: lastProviderMessageAt,
    };
  }
  if (providerRetention?.retained) {
    return {
      derivedStatus: "verified-waiting-provider",
      activeWorkKind: "agent-turn",
      lastVerifiedProgressAt:
        providerRetention.lastUpdatedAt ?? lastProviderMessageAt,
    };
  }
  if (currentProbeStatus === "active") {
    return {
      derivedStatus: "needs-attention",
      activeWorkKind: "agent-turn",
      evidence: "probe-active-while-idle",
      lastVerifiedProgressAt: lastProviderMessageAt,
    };
  }
  const settled =
    provider === "antigravity"
      ? (providerRetention?.lastUpdatedAt ?? detachedReply?.at)
      : detachedReply?.at;
  return {
    derivedStatus: "verified-idle",
    activeWorkKind: "none",
    evidence: "idle-boundary",
    lastVerifiedProgressAt: lastProviderMessageAt,
    lastVerifiedIdleAt: settled && settled > since ? settled : since,
  };
}

/** What a current probe says against a turn YA still counts as running. */
function deriveProbeConflict({
  currentProbeStatus,
  lastProviderMessageAt,
}: LivenessFacts): DerivedLiveness | undefined {
  switch (currentProbeStatus) {
    case "idle":
      return {
        derivedStatus: "needs-attention",
        activeWorkKind: "agent-turn",
        evidence: "probe-idle-while-in-turn",
        lastVerifiedProgressAt: null,
      };
    case "waiting-input":
      return {
        derivedStatus: "needs-attention",
        activeWorkKind: "waiting-input",
        evidence: "probe-waiting-input",
        lastVerifiedProgressAt: lastProviderMessageAt,
      };
    case "not-loaded":
    case "system-error":
    case "unavailable":
    case "error":
      return {
        derivedStatus: "needs-attention",
        activeWorkKind: "agent-turn",
        evidence: "probe-unhealthy",
        lastVerifiedProgressAt: lastProviderMessageAt,
      };
    default:
      return undefined;
  }
}

function deriveInTurnLiveness(facts: LivenessFacts): DerivedLiveness {
  const { lastProviderMessageAt } = facts;
  const inTurn = (
    derivedStatus: SessionLivenessDerivedStatus,
    evidence: string,
  ): DerivedLiveness => ({
    derivedStatus,
    activeWorkKind: "agent-turn",
    evidence,
    lastVerifiedProgressAt: lastProviderMessageAt,
  });
  if (facts.processAlive === false) {
    return inTurn("needs-attention", "active-process-dead");
  }
  const conflict = deriveProbeConflict(facts);
  if (conflict) return conflict;
  if (facts.activeSilenceMs < facts.longSilenceThresholdMs) {
    return lastProviderMessageAt
      ? inTurn("verified-progressing", "provider-message-recent")
      : inTurn(
          "recently-active-unverified",
          "recent-state-change-no-provider-message",
        );
  }
  if (facts.currentProbeStatus === "active") {
    return inTurn("verified-waiting-provider", "provider-probe-active");
  }
  return inTurn(
    "long-silent-unverified",
    lastProviderMessageAt
      ? "provider-message-stale"
      : "no-provider-message-observed",
  );
}

function deriveLiveness(
  state: LivenessProcessState,
  facts: LivenessFacts,
): DerivedLiveness {
  switch (state.type) {
    case "idle":
      return deriveIdleLiveness(state.since, facts);
    case "in-turn":
      return deriveInTurnLiveness(facts);
    case "waiting-input":
    case "terminated":
      return {
        derivedStatus: "needs-attention",
        activeWorkKind: state.type,
        evidence: state.type,
        lastVerifiedProgressAt: facts.lastProviderMessageAt,
      };
    default:
      return {
        derivedStatus: "needs-attention",
        activeWorkKind: "unknown",
        evidence: "unknown-state",
        lastVerifiedProgressAt: null,
      };
  }
}

/** Everything observed about the session, in the order readers list it. */
function observedEvidence({
  provider,
  state,
  processAlive,
  providerRetention,
  lastLivenessProbe,
  lastRawProviderEventAt,
  lastRawProviderEventSource,
  rawProviderEventIsRecent,
}: BuildSessionLivenessSnapshotInput & {
  rawProviderEventIsRecent: boolean;
}): string[] {
  const evidence = [`state:${state.type}`, `provider:${provider}`];
  if (processAlive !== undefined) {
    evidence.push(processAlive ? "process:alive" : "process:dead");
  }
  if (providerRetention?.retained) {
    evidence.push("provider-retained");
    for (const reason of providerRetention.reasons) {
      evidence.push(`provider-retention:${reason}`);
    }
  }
  if (providerRetention?.backgroundWork?.length) {
    evidence.push(
      `provider-background-work:${providerRetention.backgroundWork.length}`,
    );
  }
  if (providerRetention?.foregroundWaits?.length) {
    evidence.push(
      `provider-foreground-waits:${providerRetention.foregroundWaits.length}`,
    );
  }
  if (lastLivenessProbe) {
    evidence.push(`probe:${lastLivenessProbe.status}`);
    evidence.push(`probe-source:${lastLivenessProbe.source}`);
  }
  if (lastRawProviderEventAt) {
    evidence.push("raw-provider-event-observed");
    if (lastRawProviderEventSource) {
      evidence.push(`raw-provider-event-source:${lastRawProviderEventSource}`);
    }
    if (rawProviderEventIsRecent) evidence.push("raw-provider-event-recent");
  }
  return evidence;
}

export function buildSessionLivenessSnapshot(
  input: BuildSessionLivenessSnapshotInput,
): SessionLivenessSnapshot {
  const {
    provider,
    state,
    startedAt,
    lastStateChangeAt,
    lastProviderMessageAt,
    lastRawProviderEventAt = null,
    lastRawProviderEventSource = null,
    lastLivenessProbe,
    processAlive,
    providerRetention,
    lastWakeReason = null,
    queueDepth,
    deferredQueueDepth,
    now = new Date(),
    longSilenceThresholdMs = DEFAULT_LONG_SILENCE_THRESHOLD_MS,
  } = input;
  const isRecent = (at: Date | null | undefined) => {
    const ageMs = elapsedMs(now, at);
    return ageMs !== null && ageMs <= longSilenceThresholdMs;
  };
  const serializedProviderRetention =
    serializeProviderRetention(providerRetention);
  const probeIsCurrent =
    lastLivenessProbe !== null &&
    lastLivenessProbe.checkedAt.getTime() >= lastStateChangeAt.getTime() &&
    isRecent(lastLivenessProbe.checkedAt);
  const derived = deriveLiveness(state, {
    provider,
    providerRetention,
    processAlive,
    lastProviderMessageAt,
    activeSilenceMs:
      elapsedMs(now, lastProviderMessageAt ?? lastStateChangeAt ?? startedAt) ??
      0,
    currentProbeStatus: probeIsCurrent ? lastLivenessProbe.status : undefined,
    now,
    longSilenceThresholdMs,
  });
  const evidence = observedEvidence({
    ...input,
    rawProviderEventIsRecent: isRecent(lastRawProviderEventAt),
  });
  if (derived.evidence) evidence.push(derived.evidence);

  return {
    checkedAt: now.toISOString(),
    derivedStatus: derived.derivedStatus,
    activeWorkKind: derived.activeWorkKind,
    state: state.type,
    evidence,
    lastProviderMessageAt: isoOrNull(lastProviderMessageAt),
    lastRawProviderEventAt: isoOrNull(lastRawProviderEventAt),
    lastRawProviderEventSource,
    lastStateChangeAt: lastStateChangeAt.toISOString(),
    lastVerifiedProgressAt: isoOrNull(derived.lastVerifiedProgressAt),
    lastVerifiedIdleAt: isoOrNull(derived.lastVerifiedIdleAt),
    lastLivenessProbeAt: isoOrNull(lastLivenessProbe?.checkedAt),
    lastLivenessProbeStatus: lastLivenessProbe?.status ?? null,
    lastLivenessProbeSource: lastLivenessProbe?.source ?? null,
    ...(lastLivenessProbe?.detail
      ? { lastLivenessProbeDetail: lastLivenessProbe.detail }
      : {}),
    silenceMs: elapsedMs(now, lastProviderMessageAt),
    longSilenceThresholdMs,
    ...(processAlive !== undefined ? { processAlive } : {}),
    ...(serializedProviderRetention
      ? { providerRetention: serializedProviderRetention }
      : {}),
    ...(lastWakeReason ? { lastWakeReason } : {}),
    queueDepth,
    deferredQueueDepth,
  };
}
