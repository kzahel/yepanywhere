import type { AgentStatus } from "@yep-anywhere/shared";
import type { ProviderSubagentState } from "@yep-anywhere/shared/provider-child-status";
import { describe, expect, it } from "vitest";
import { reviveRetention } from "../../src/sdk/providers/hosted-provider-snapshots.js";
import type { ProviderRetentionSnapshot } from "../../src/sdk/types.js";
import {
  overlayProviderChildStatuses,
  type ProviderChildStatusProcess,
  providerChildPageStatus,
} from "../../src/sessions/provider-child-status.js";

const NOW = Date.parse("2026-12-23T10:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const process = (
  retention: Partial<ProviderRetentionSnapshot>,
  overrides: Partial<ProviderChildStatusProcess> = {},
): ProviderChildStatusProcess => ({
  state: { type: "in-turn" },
  isProcessAlive: true,
  getProviderRetentionSnapshot: () =>
    ({
      retained: false,
      reasons: [],
      ...retention,
    }) as ProviderRetentionSnapshot,
  ...overrides,
});
const ended = (
  status: ProviderSubagentState["status"],
  ms: number,
): ProviderSubagentState[] => [{ id: "child", status, at: ago(ms) }];

describe("providerChildPageStatus", () => {
  const page = (
    transcriptStatus: AgentStatus,
    owner: ProviderChildStatusProcess | undefined,
    { isExternal = false, recordAge = 60 * 60_000 } = {},
  ) =>
    providerChildPageStatus(
      {
        id: "child",
        transcriptStatus,
        messages: [{ timestamp: ago(recordAge) }, {}],
      },
      { process: owner, isExternal },
      NOW,
    );

  it("does not leave a child that died mid-turn running", () => {
    expect(page("running", process({ subagents: [] }))).toBe("interrupted");
    expect(
      page("running", process({ subagents: ended("failed", 60_000) })),
    ).toBe("failed");
  });

  it("keeps following until the final records reach the file", () => {
    const owner = process({ subagents: ended("completed", 1_000) });
    expect(page("running", owner)).toBe("running");
    expect(page("completed", owner)).toBe("completed");
  });

  it("reports a resumed child as running over its finished transcript", () => {
    expect(page("completed", process({ subagents: ended("running", 0) }))).toBe(
      "running",
    );
  });

  it("uses the transcript when the owner reports no lifecycle", () => {
    expect(page("running", process({}))).toBe("running");
    // The last record of a dead process still lists the work it held.
    expect(
      page(
        "completed",
        process(
          { subagents: ended("running", 0) },
          { state: { type: "terminated" } },
        ),
      ),
    ).toBe("completed");
  });

  it("settles an unowned child once its transcript goes quiet", () => {
    expect(page("running", undefined)).toBe("interrupted");
    expect(page("running", undefined, { recordAge: 30_000 })).toBe("running");
    expect(page("running", undefined, { isExternal: true })).toBe("running");
    expect(page("completed", undefined)).toBe("completed");
  });
});

describe("overlayProviderChildStatuses", () => {
  const children = [
    { id: "child", parentSessionId: "parent", updatedAt: ago(0) },
  ];

  it("claims nothing without a live owning process", () => {
    const retention = { subagents: ended("running", 0) };
    expect(overlayProviderChildStatuses(children, undefined)).toBe(children);
    expect(
      overlayProviderChildStatuses(
        children,
        process(retention, { isProcessAlive: false }),
      ),
    ).toBe(children);
    expect(
      overlayProviderChildStatuses(children, process(retention)),
    ).toMatchObject([{ id: "child", status: "running" }]);
  });

  it("tells a reattached worker's empty record from an older worker's", () => {
    // The host sends snapshots as JSON.
    const revive = (value: Partial<ProviderRetentionSnapshot>) =>
      reviveRetention(
        JSON.parse(JSON.stringify({ retained: false, reasons: [], ...value })),
      );
    expect(overlayProviderChildStatuses(children, process(revive({})))).toBe(
      children,
    );
    expect(
      overlayProviderChildStatuses(
        children,
        process(revive({ subagents: [] })),
      ),
    ).toMatchObject([{ settled: true }]);
  });
});
