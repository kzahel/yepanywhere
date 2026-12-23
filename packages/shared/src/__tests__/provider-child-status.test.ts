import { describe, expect, it } from "vitest";
import type { ProviderChildSessionSummary } from "../app-types.js";
import {
  PROVIDER_SUBAGENT_STATE_LIMIT,
  normalizeProviderSubagentStates,
  type ProviderSubagentState,
  providerChildStatus,
  withProviderChildStatuses,
} from "../provider-child-status.js";
import type { ProviderWorkItem } from "../session-liveness.js";

const at = "2026-12-23T10:00:00.000Z";
const work = (id: string, kind: ProviderWorkItem["kind"] = "subagent") =>
  ({ id, kind, source: "test" }) as ProviderWorkItem;
const state = (id: string, status: ProviderSubagentState["status"]) => ({
  id,
  status,
  at,
});
const summary = (id: string): ProviderChildSessionSummary => ({
  id,
  parentSessionId: "parent",
  updatedAt: at,
});

describe("providerChildStatus", () => {
  it("reads running from either work list, for the exact child only", () => {
    expect(
      providerChildStatus({ id: "a" }, { foregroundWaits: [work("a")] }),
    ).toEqual({ status: "running" });
    expect(
      providerChildStatus({ id: "a" }, { backgroundWork: [work("a")] }),
    ).toEqual({ status: "running" });
    expect(
      providerChildStatus(
        { id: "a" },
        { backgroundWork: [work("a", "shell")], subagents: [] },
      ),
    ).toEqual({ settled: true });
  });

  it("prefers a reported end over the work item that outlives it", () => {
    expect(
      providerChildStatus(
        { id: "a" },
        { backgroundWork: [work("a")], subagents: [state("a", "failed")] },
      ),
    ).toEqual({ status: "failed" });
  });

  it("separates a child known to have stopped from missing evidence", () => {
    expect(providerChildStatus({ id: "a" }, { subagents: [] })).toEqual({
      settled: true,
    });
    // No list at all: an older worker, a restart, or no lifecycle support.
    expect(providerChildStatus({ id: "a" }, { backgroundWork: [] })).toEqual(
      {},
    );
  });

  it("claims nothing for an unlisted nested child, but trusts a report", () => {
    const nested = { id: "a", spawnDepth: 2 };
    expect(providerChildStatus(nested, { subagents: [] })).toEqual({});
    expect(
      providerChildStatus(nested, { subagents: [state("a", "completed")] }),
    ).toEqual({ status: "completed" });
  });

  it("claims nothing when a full record may have dropped the child", () => {
    const subagents = Array.from(
      { length: PROVIDER_SUBAGENT_STATE_LIMIT },
      (_, index) => state(`other-${index}`, "completed"),
    );
    expect(providerChildStatus({ id: "a" }, { subagents })).toEqual({});
  });
});

describe("withProviderChildStatuses", () => {
  it("replaces an earlier overlay and keeps unchanged children", () => {
    const running = withProviderChildStatuses([summary("a"), summary("b")], {
      foregroundWaits: [work("a")],
      subagents: [],
    });
    expect(running).toEqual([
      { ...summary("a"), status: "running" },
      { ...summary("b"), settled: true },
    ]);

    const ended = withProviderChildStatuses(running, {
      subagents: [state("a", "completed")],
    });
    expect(ended[0]).toEqual({ ...summary("a"), status: "completed" });
    expect(ended[1]).toBe(running[1]);

    // Evidence that no longer covers the child clears what it said.
    expect(withProviderChildStatuses(ended, {})).toEqual([
      summary("a"),
      summary("b"),
    ]);
    expect(withProviderChildStatuses(ended, undefined)).toBe(ended);
  });
});

describe("normalizeProviderSubagentStates", () => {
  it("keeps absent apart from empty and drops malformed entries", () => {
    expect(normalizeProviderSubagentStates(undefined)).toBeUndefined();
    expect(normalizeProviderSubagentStates([])).toEqual([]);
    expect(
      normalizeProviderSubagentStates([
        null,
        { id: "a", status: "paused", at },
        { id: "", status: "running", at },
        { ...state("b", "running"), extra: 1 },
      ]),
    ).toEqual([state("b", "running")]);
  });
});
