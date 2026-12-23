import type { SessionLivenessSnapshot } from "@yep-anywhere/shared";
import { withProviderChildStatuses } from "@yep-anywhere/shared/provider-child-status";
import { describe, expect, it } from "vitest";
import {
  providerChildDisplayStatus,
  providerChildTurn,
} from "../providerChildStatus";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const at = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();

function liveness(
  fields: Partial<SessionLivenessSnapshot> = {},
): SessionLivenessSnapshot {
  const state = fields.state ?? "in-turn";
  return {
    checkedAt: at(0),
    derivedStatus: "verified-progressing",
    activeWorkKind: "agent-turn",
    state,
    evidence: [`state:${state}`],
    lastProviderMessageAt: null,
    lastRawProviderEventAt: null,
    lastRawProviderEventSource: null,
    lastStateChangeAt: at(-60),
    lastVerifiedProgressAt: null,
    lastVerifiedIdleAt: null,
    lastLivenessProbeAt: null,
    lastLivenessProbeStatus: null,
    lastLivenessProbeSource: null,
    silenceMs: null,
    longSilenceThresholdMs: 300_000,
    queueDepth: 0,
    deferredQueueDepth: 0,
    ...fields,
  };
}

const unknown = (updatedAt: string) => ({ updatedAt });

describe("providerChildDisplayStatus", () => {
  it("shows a reported status whatever the parent or the clock says", () => {
    for (const status of [
      "running",
      "completed",
      "failed",
      "interrupted",
    ] as const)
      for (const child of [
        { status, updatedAt: at(-5) },
        { status, updatedAt: at(-7200) },
      ])
        for (const turn of [{ inTurn: true }, { inTurn: false }])
          expect(providerChildDisplayStatus(child, turn, NOW)).toBe(status);
  });

  it("finishes a stopped child of unknown outcome even in a busy turn", () => {
    expect(
      providerChildDisplayStatus(
        { settled: true, updatedAt: at(-1) },
        { inTurn: true },
        NOW,
      ),
    ).toBe("finished");
  });

  it("infers from three minutes of activity only when nothing is reported", () => {
    const turn = { inTurn: true };
    const status = (updatedAt: string, given = turn) =>
      providerChildDisplayStatus(unknown(updatedAt), given, NOW);
    expect(status(at(-179))).toBe("running");
    expect(status(at(-180))).toBe("finished");
    expect(status(at(-1), { inTurn: false })).toBe("finished");
    expect(status("not a time")).toBe("finished");
  });

  it("does not revive an earlier turn's child in the next turn", () => {
    const second = providerChildTurn("in-turn", liveness());
    expect(providerChildDisplayStatus(unknown(at(-61)), second, NOW)).toBe(
      "finished",
    );
    expect(providerChildDisplayStatus(unknown(at(-59)), second, NOW)).toBe(
      "running",
    );
    // A child still at work from the first turn is reported, not inferred.
    const [carried] = withProviderChildStatuses(
      [
        {
          id: "019b0000-0000-7000-8000-000000000001",
          parentSessionId: "parent",
          title: "Reviewer",
          updatedAt: at(-300),
        },
      ],
      {
        backgroundWork: [
          {
            id: "019b0000-0000-7000-8000-000000000001",
            kind: "subagent",
            label: "Reviewer",
            source: "codex:subAgentActivity",
          },
        ],
      },
    );
    expect(providerChildDisplayStatus(carried!, second, NOW)).toBe("running");
  });
});

describe("providerChildTurn", () => {
  it("keeps the children of a turn that an approval paused", () => {
    expect(providerChildTurn("waiting-input", liveness())).toEqual({
      inTurn: true,
    });
    const resumed = providerChildTurn(
      "in-turn",
      liveness({
        lastStateChangeAt: at(-2),
        lastWakeReason: {
          at: at(-2),
          fromState: "waiting-input",
          reason: "tool-approval-resolved",
        },
      }),
    );
    expect(resumed).toEqual({ inTurn: true });
    expect(providerChildDisplayStatus(unknown(at(-90)), resumed, NOW)).toBe(
      "running",
    );
  });

  it("takes the turn start only from a snapshot the server reported", () => {
    expect(
      providerChildTurn("in-turn", liveness({ evidence: ["stream:recent"] })),
    ).toEqual({ inTurn: true });
    expect(providerChildTurn("in-turn", null)).toEqual({ inTurn: true });
    expect(providerChildTurn("in-turn", liveness())).toEqual({
      inTurn: true,
      startedAt: at(-60),
    });
  });

  it("treats a session held only by background work as out of turn", () => {
    expect(providerChildTurn("in-turn", liveness({ state: "idle" }))).toEqual({
      inTurn: false,
    });
    expect(providerChildTurn(undefined, liveness())).toEqual({ inTurn: false });
  });
});
