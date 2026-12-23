import { describe, expect, it } from "vitest";
import type { ProviderChildSessionSummary } from "../app-types.js";
import {
  normalizeProviderSubagentStates,
  type ProviderSubagentState,
  providerChildStatus,
  withProviderChildStatuses,
} from "../provider-child-status.js";
import type { ProviderWorkItem } from "../session-liveness.js";

const work = (id: string, kind: ProviderWorkItem["kind"] = "subagent") =>
  ({ id, kind, source: "test" }) as ProviderWorkItem;
const state = (
  id: string,
  status: ProviderSubagentState["status"],
): ProviderSubagentState => ({ id, status });
const summary = (id: string): ProviderChildSessionSummary => ({
  id,
  parentSessionId: "parent",
  updatedAt: "2026-12-23T10:00:00.000Z",
});

describe("providerChildStatus", () => {
  it("reads running from either work list, for the exact child only", () => {
    const running = { status: "running" };
    expect(providerChildStatus("a", { foregroundWaits: [work("a")] })).toEqual(
      running,
    );
    expect(providerChildStatus("a", { backgroundWork: [work("a")] })).toEqual(
      running,
    );
    expect(
      providerChildStatus("a", { backgroundWork: [work("a", "shell")] }),
    ).toEqual({});
  });

  it("prefers a reported end over the work item that outlives it", () => {
    expect(
      providerChildStatus("a", {
        backgroundWork: [work("a")],
        subagents: [state("a", "failed")],
      }),
    ).toEqual({ status: "failed" });
  });

  it("claims nothing about a child no record names", () => {
    expect(
      providerChildStatus("a", {
        subagents: [state("b", "completed")],
        backgroundWork: [work("c")],
      }),
    ).toEqual({});
  });

  it("keeps a reported stop without an outcome apart from unknown", () => {
    expect(
      providerChildStatus("a", { subagents: [state("a", "settled")] }),
    ).toEqual({ settled: true });
  });
});

describe("withProviderChildStatuses", () => {
  it("replaces an earlier overlay and keeps unchanged children", () => {
    const running = withProviderChildStatuses([summary("a"), summary("b")], {
      foregroundWaits: [work("a")],
      subagents: [state("b", "settled")],
    });
    expect(running).toEqual([
      { ...summary("a"), status: "running" },
      { ...summary("b"), settled: true },
    ]);

    const ended = withProviderChildStatuses(running, {
      subagents: [state("a", "completed"), state("b", "settled")],
    });
    expect(ended[0]).toEqual({ ...summary("a"), status: "completed" });
    expect(ended[1]).toBe(running[1]);

    // A record that no longer names a child clears what it said.
    expect(withProviderChildStatuses(ended, {})).toEqual([
      summary("a"),
      summary("b"),
    ]);
    expect(withProviderChildStatuses(ended, undefined)).toBe(ended);
  });
});

describe("normalizeProviderSubagentStates", () => {
  it("drops malformed entries", () => {
    expect(normalizeProviderSubagentStates(undefined)).toBeUndefined();
    expect(
      normalizeProviderSubagentStates([
        null,
        { id: "a", status: "paused" },
        { id: "", status: "running" },
        { ...state("b", "running"), extra: 1 },
      ]),
    ).toEqual([state("b", "running")]);
  });
});
