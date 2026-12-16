import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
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

function pendingBash(command: string, timestamp?: string): RenderItem[] {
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
    expect(bar()?.getAttribute("data-composer-provider-phase")).toBe("waiting");
    expect(screen.getByText("Waiting on")).toBeTruthy();
    expect(screen.getByText("4m · run_command")).toBeTruthy();

    const withProviderMessage = {
      ...waiting,
      lastProviderMessageAt: iso(20_000),
    };
    rerenderBar({ sessionLiveness: withProviderMessage });
    expect(bar()).toBeNull();

    act(() => vi.advanceTimersByTime(10_000));
    const withStreamProgress = {
      ...withProviderMessage,
      lastVerifiedProgressAt: iso(30_000),
    };
    rerenderBar({ sessionLiveness: withStreamProgress });
    act(() => vi.advanceTimersByTime(QUIET_STATUS_AFTER_MS - 1));
    expect(bar()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(bar()).not.toBeNull();

    rerenderBar({
      sessionLiveness: {
        ...withStreamProgress,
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

  it("starts the background quiet period at idle and clears when retention ends", () => {
    const retention = {
      retained: true,
      reasons: ["background-tasks"],
      backgroundWork: [devEnvWait],
    };
    const idle = liveness({
      state: "idle",
      derivedStatus: "verified-waiting-provider",
      lastProviderMessageAt: iso(-60_000),
      providerRetention: retention,
    });
    const { rerenderBar } = renderBar({
      canStopOwnedProcess: false,
      sessionLiveness: idle,
    });

    expect(screen.queryByText("Still running")).toBeNull();
    act(() => vi.advanceTimersByTime(QUIET_STATUS_AFTER_MS));
    expect(screen.getByText("Still running")).toBeTruthy();

    rerenderBar({
      sessionLiveness: {
        ...idle,
        derivedStatus: "verified-idle",
        providerRetention: { ...retention, retained: false },
      },
    });
    expect(bar()).toBeNull();
  });

  it("expands to list every item with its full command", () => {
    const second: ProviderWorkItem = {
      id: "agent-1",
      kind: "subagent",
      label: "Explore the repo",
      startedAt: iso(-2 * 60_000),
      source: "task_started",
    };
    const command = "sleep 600";
    const shell = { ...devEnvWait, label: command, command };
    renderBar({
      sessionLiveness: liveness({
        lastStateChangeAt: iso(-60_000),
        providerRetention: {
          retained: false,
          reasons: [],
          foregroundWaits: [shell, second],
        },
      }),
    });
    const toggle = screen.getByRole("button", { expanded: false });
    expect(toggle.textContent).toContain(`2 tasks · ${shell.command}`);
    expect(screen.queryByRole("list")).toBeNull();
    const details = document.getElementById(
      toggle.getAttribute("aria-controls") ?? "",
    );
    expect(details?.hidden).toBe(true);

    fireEvent.click(toggle);
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    const shellRow = within(items[0]!);
    expect(shellRow.getByRole("code").textContent).toBe(command);
    expect(shellRow.getAllByText(command)).toHaveLength(1);
    expect(shellRow.getByText(/started 4m ago · shell/)).toBeTruthy();
    expect(items[1]?.textContent).toContain("Explore the repo");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(toggle);
    expect(screen.queryByRole("list")).toBeNull();
    expect(details?.hidden).toBe(true);
  });

  it("shows an undated pending call after observing it for the quiet window", () => {
    renderBar({ activityRenderItems: pendingBash("sleep 600") });
    act(() => vi.advanceTimersByTime(QUIET_STATUS_AFTER_MS - 1));
    expect(bar()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    fireEvent.click(screen.getByRole("button", { name: /Waiting on.*Bash/ }));
    expect(screen.getByRole("code").textContent).toBe("sleep 600");
  });

  it("uses a dated pending call across a steer within the live provider turn", () => {
    const prompt = (id: string, offset: number): RenderItem => ({
      type: "user_prompt",
      id,
      content: id,
      sourceMessages: [{ type: "user", timestamp: iso(offset) }],
    });
    const runCommand = (id: string, offset: number): RenderItem => ({
      type: "tool_call",
      id,
      toolName: "run_command",
      toolInput: { CommandLine: id },
      status: "pending",
      sourceMessages: [{ type: "assistant", timestamp: iso(offset) }],
    });
    const activityRenderItems = [
      prompt("Earlier request", -120_000),
      runCommand("Orphaned tool", -119_000),
      prompt("Start current turn", -61_000),
      runCommand("sleep 600", -55_000),
      prompt("Steer current turn", -35_000),
    ];
    const { rerenderBar } = renderBar({ activityRenderItems });
    expect(bar()).toBeNull();

    rerenderBar({
      sessionLiveness: liveness({ lastStateChangeAt: iso(-60_000) }),
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Waiting on.*run_command/ }),
    );
    expect(screen.getByRole("code").textContent).toBe("sleep 600");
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
  });
});
