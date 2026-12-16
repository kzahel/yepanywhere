import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type {
  ProviderWorkItem,
  SessionLivenessSnapshot,
} from "@yep-anywhere/shared";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { deriveComposerProviderPhase } from "../../lib/sessionComposerProviderPhase";
import { QUIET_STATUS_AFTER_MS } from "../../lib/sessionQuietStatus";
import {
  ComposerProviderPhaseBar,
  type ComposerProviderPhaseBarProps,
} from "../ComposerProviderPhaseBar";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function liveness(
  fields: Partial<SessionLivenessSnapshot>,
): SessionLivenessSnapshot {
  return {
    checkedAt: iso(0),
    derivedStatus: "recently-active-unverified",
    activeWorkKind: "agent-turn",
    state: "in-turn",
    evidence: [],
    lastProviderMessageAt: null,
    lastRawProviderEventAt: null,
    lastRawProviderEventSource: null,
    lastStateChangeAt: iso(0),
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

const devEnvWait: ProviderWorkItem = {
  id: "exec-1",
  kind: "shell",
  label: "run_command",
  command: "~/code/tomfit-context/bin/dev-env ls --all --format=json",
  startedAt: iso(-4 * 60_000),
  source: "acp",
};

function pendingBash(command: string, timestamp: string): RenderItem[] {
  return [
    { type: "user_prompt", id: "u1", content: "go", sourceMessages: [] },
    {
      type: "tool_call",
      id: "tool-1",
      toolName: "Bash",
      toolInput: { command },
      status: "pending",
      sourceMessages: [{ type: "assistant", timestamp }],
    },
  ];
}

function renderBar(props: Partial<ComposerProviderPhaseBarProps>) {
  const all: ComposerProviderPhaseBarProps = {
    activityRenderItems: [],
    canStopOwnedProcess: true,
    hidden: false,
    ownsProcess: true,
    sessionLiveness: null,
    ...props,
  };
  const view = render(
    <I18nProvider>
      <ComposerProviderPhaseBar {...all} />
    </I18nProvider>,
  );
  return {
    ...view,
    rerenderBar: (next: Partial<ComposerProviderPhaseBarProps>) =>
      view.rerender(
        <I18nProvider>
          <ComposerProviderPhaseBar {...all} {...next} />
        </I18nProvider>,
      ),
  };
}

const bar = () => document.querySelector("[data-composer-provider-phase]");

describe("ComposerProviderPhaseBar", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("appears only after the quiet threshold and clears on fresh output", () => {
    const waiting = liveness({
      lastStateChangeAt: iso(-10_000),
      providerRetention: {
        retained: false,
        reasons: [],
        foregroundWaits: [devEnvWait],
      },
    });
    const { rerenderBar } = renderBar({ sessionLiveness: waiting });
    expect(bar()).toBeNull();

    act(() => vi.advanceTimersByTime(QUIET_STATUS_AFTER_MS - 10_001));
    expect(bar()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(bar()?.getAttribute("data-composer-provider-phase")).toBe(
      "waiting",
    );
    expect(screen.getByText("Waiting on")).toBeTruthy();
    expect(screen.getByText("4m · run_command")).toBeTruthy();

    rerenderBar({
      sessionLiveness: { ...waiting, lastProviderMessageAt: iso(20_000) },
    });
    expect(bar()).toBeNull();
    act(() => vi.advanceTimersByTime(QUIET_STATUS_AFTER_MS));
    expect(bar()).not.toBeNull();

    // The wait resolving clears the bar without waiting for output.
    rerenderBar({
      sessionLiveness: {
        ...waiting,
        lastProviderMessageAt: iso(20_000),
        providerRetention: { retained: false, reasons: [] },
      },
    });
    expect(bar()).toBeNull();
  });

  it("stays hidden while an approval or question panel is open", () => {
    renderBar({
      hidden: true,
      sessionLiveness: liveness({
        lastStateChangeAt: iso(-60_000),
        providerRetention: {
          retained: false,
          reasons: [],
          foregroundWaits: [devEnvWait],
        },
      }),
    });
    expect(bar()).toBeNull();
  });

  it("shows retained background work after an ended turn", () => {
    renderBar({
      canStopOwnedProcess: false,
      sessionLiveness: liveness({
        state: "idle",
        derivedStatus: "verified-idle",
        activeWorkKind: "none",
        lastStateChangeAt: iso(-60_000),
        providerRetention: {
          retained: true,
          reasons: ["background-tasks"],
          backgroundWork: [
            {
              id: "bg-1",
              kind: "shell",
              label: "dev server",
              command: "pnpm dev",
              startedAt: iso(-12 * 60_000),
              source: "background_tasks_changed",
            },
          ],
        },
      }),
    });
    expect(bar()?.getAttribute("data-composer-provider-phase")).toBe(
      "background",
    );
    expect(screen.getByText("Still running")).toBeTruthy();
    expect(screen.getByText("12m · dev server")).toBeTruthy();
  });

  it("expands to list every item with its full command", () => {
    const second: ProviderWorkItem = {
      id: "agent-1",
      kind: "subagent",
      label: "Explore the repo",
      startedAt: iso(-2 * 60_000),
      source: "task_started",
    };
    renderBar({
      sessionLiveness: liveness({
        lastStateChangeAt: iso(-60_000),
        providerRetention: {
          retained: false,
          reasons: [],
          foregroundWaits: [devEnvWait, second],
        },
      }),
    });
    const toggle = screen.getByRole("button", { expanded: false });
    expect(screen.getByText("4m · 2 tasks · run_command")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();

    fireEvent.click(toggle);
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain(devEnvWait.command);
    expect(items[0]?.textContent).toContain("started 4m ago · shell");
    expect(items[1]?.textContent).toContain("Explore the repo");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("falls back to the pending tool call when no waits are reported", () => {
    renderBar({
      activityRenderItems: pendingBash("sleep 600", iso(-45_000)),
      sessionLiveness: liveness({ lastStateChangeAt: iso(-50_000) }),
    });
    expect(bar()?.getAttribute("data-composer-provider-phase")).toBe(
      "waiting",
    );
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByRole("listitem").textContent).toContain("sleep 600");
  });
});

describe("deriveComposerProviderPhase", () => {
  const items = pendingBash("sleep 600", iso(-45_000));

  it("uses no transcript fallback without an owned, unsettled turn", () => {
    const base = {
      liveness: liveness({}),
      ownsProcess: true,
      canStopOwnedProcess: true,
      items,
    };
    expect(deriveComposerProviderPhase(base)?.work[0]?.command).toBe(
      "sleep 600",
    );
    expect(
      deriveComposerProviderPhase({ ...base, canStopOwnedProcess: false }),
    ).toBeNull();
    expect(
      deriveComposerProviderPhase({ ...base, ownsProcess: false }),
    ).toBeNull();
    expect(
      deriveComposerProviderPhase({
        ...base,
        liveness: liveness({ derivedStatus: "verified-idle" }),
      }),
    ).toBeNull();
  });

  it("treats background work during a turn without waits as background", () => {
    const phase = deriveComposerProviderPhase({
      liveness: liveness({
        providerRetention: {
          retained: true,
          reasons: [],
          backgroundWork: [devEnvWait],
        },
      }),
      ownsProcess: true,
      canStopOwnedProcess: true,
      items,
    });
    expect(phase?.phase).toBe("background");
    expect(phase?.workCount).toBe(1);
  });
});
