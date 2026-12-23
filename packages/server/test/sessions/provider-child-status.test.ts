import type { AgentStatus } from "@yep-anywhere/shared";
import type { ProviderSubagentState } from "@yep-anywhere/shared/provider-child-status";
import { describe, expect, it, vi } from "vitest";
import type { ProviderRetentionSnapshot } from "../../src/sdk/types.js";
import {
  overlayProviderChildStatuses,
  type ProviderChildStatusProcess,
  providerChildPageStatus,
} from "../../src/sessions/provider-child-status.js";

const NOW = Date.parse("2026-12-23T10:00:00.000Z");
const process = (
  status?: ProviderSubagentState["status"],
  overrides: Partial<ProviderChildStatusProcess> = {},
): ProviderChildStatusProcess => ({
  state: { type: "in-turn" },
  isProcessAlive: true,
  getProviderRetentionSnapshot: (): ProviderRetentionSnapshot => ({
    retained: false,
    reasons: [],
    subagents: status && [{ id: "child", status }],
  }),
  ...overrides,
});
const terminated = { state: { type: "terminated" } };

describe("providerChildPageStatus", () => {
  const page = (
    status: AgentStatus,
    process: ProviderChildStatusProcess | undefined,
    recordAgeMs = 60 * 60_000,
    { statusFromTranscript = true, isExternal = false } = {},
  ) =>
    providerChildPageStatus(
      {
        id: "child",
        status,
        ...(statusFromTranscript ? { statusFromTranscript } : {}),
        messages: [
          { timestamp: new Date(NOW - recordAgeMs).toISOString() },
          {},
        ],
      },
      { process, isExternal },
      NOW,
    );

  it("takes the live end at once, whatever the transcript suggests", () => {
    expect(page("running", process("failed"), 0)).toBe("failed");
    expect(page("running", process("settled"), 0)).toBe("interrupted");
    expect(page("completed", process("settled"))).toBe("completed");
  });

  it("reports a resumed child as running over its finished transcript", () => {
    expect(page("completed", process("running"))).toBe("running");
  });

  it("trusts an unreported transcript during a live turn", () => {
    expect(page("running", process())).toBe("running");
    const idle = process(undefined, { state: { type: "idle" } });
    expect(page("running", idle)).toBe("interrupted");
    expect(page("running", idle, 30_000)).toBe("running");
  });

  it("does not age a native status or an externally active session", () => {
    const hour = 60 * 60_000;
    for (const facts of [{ statusFromTranscript: false }, { isExternal: true }])
      expect(page("running", undefined, hour, facts)).toBe("running");
  });

  it("treats a terminated owner like none", () => {
    // Its last record still lists the work that died with it.
    for (const owner of [undefined, process("running", terminated)]) {
      expect(page("running", owner)).toBe("interrupted");
      expect(page("running", owner, 30_000)).toBe("running");
      expect(page("completed", owner)).toBe("completed");
    }
  });
});

describe("overlayProviderChildStatuses", () => {
  const children = [
    {
      id: "child",
      parentSessionId: "parent",
      updatedAt: new Date(NOW).toISOString(),
    },
  ];

  it("claims nothing without a live owning process", () => {
    for (const owner of [
      undefined,
      process("running", { isProcessAlive: false }),
      process("running", terminated),
    ])
      expect(overlayProviderChildStatuses(children, owner)).toBe(children);
  });

  it("reads the record without starting native reconciliation", () => {
    const read = vi.fn(process("running").getProviderRetentionSnapshot!);
    expect(
      overlayProviderChildStatuses(
        children,
        process(undefined, { getProviderRetentionSnapshot: read }),
      ),
    ).toMatchObject([{ status: "running" }]);
    expect(read.mock.calls).toEqual([[{ reconcile: false }]]);
  });
});
