// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render as renderBare,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SESSION_TOOLBAR_PRIORITY } from "../../hooks/useSessionToolbarPresence";
import { I18nProvider } from "../../i18n";
import { UI_KEYS } from "../../lib/storageKeys";
import toolbarStyles from "../MessageInputToolbar.module.css";
import {
  MessageInputToolbarView,
  type MessageInputToolbarViewProps,
} from "../MessageInputToolbar";

const { mockVoiceToggle } = vi.hoisted(() => ({ mockVoiceToggle: vi.fn() }));

vi.mock("../VoiceInputButton", () => ({
  VoiceInputButton: () => (
    <button type="button" onClick={() => mockVoiceToggle()}>
      voice
    </button>
  ),
}));

const render = (ui: ReactNode) => renderBare(ui, { wrapper: I18nProvider });

const toolbarVisibility: MessageInputToolbarViewProps["visibility"] = {
  modeSelector: false,
  steerNow: true,
  attachments: false,
  slashMenu: false,
  thinkingToggle: true,
  renderMode: false,
  conversationView: false,
  browserDebug: false,
  microphone: false,
  waveform: false,
  shortcutsHelp: false,
  transcriptSearch: false,
  contextUsage: false,
  btw: false,
  syntheticDone: false,
  topicShift: false,
  sessionStatus: false,
  projectQueue: false,
  projectQueueNewSessionShortcut: false,
  composerRecall: false,
};

const toolbarT = ((key: string, params?: Record<string, string>) => {
  const translations: Record<string, string> = {
    modelSettingsEffortTitle: "Effort Level",
    modelSettingsThinkingAutoLabel: "Auto",
    modelSettingsThinkingOffLabel: "Off",
    modelSettingsThinkingOnLabel: "On",
    modelSettingsThinkingTitle: "Thinking Mode",
    newSessionThinkingAuto: "Thinking: auto",
    newSessionThinkingOff: "Thinking: off",
    newSessionThinkingOn: `Thinking: on (${params?.level ?? ""})`,
    toolbarThinkingTitle: `${params?.current ?? ""}. Click to choose; right-click or long-press to toggle off/on. Applies next turn.`,
    appearanceToolbarHide: "Hide",
    toolbarAttachFiles: "Attach files",
    toolbarKeyboardShortcutsAria: "Session keyboard shortcuts",
    toolbarQueueLabel: "Queue message",
    toolbarQueueTooltip: "Queue for the next regular delivery\nCtrl+Enter",
    toolbarProjectQueueLabel: "Queue for Project Queue",
    toolbarProjectQueueTooltip:
      "Send after all sessions in this project are idle",
    toolbarProjectQueueTooltipWithShortcut:
      "Send after all sessions in this project are idle\nCtrl+Enter",
    toolbarProjectQueueNewSessionLabel:
      "Queue as new session for Project Queue",
    toolbarProjectQueueNewSessionTooltip:
      "Start a new session after all sessions in this project are idle",
    toolbarSteerNowLabel: "Steer now",
    toolbarSteerNowShortLabel: "Now",
    toolbarSteerNowTooltip: "Steer current turn now",
    toolbarSteerTooltip: "Steer current turn\nEnter",
    toolbarSend: "Send",
    toolbarOverflowMenu: "More toolbar controls",
    toolbarBrowserDebugMenu: "Browser debugging actions",
    toolbarBrowserDebugReload: "Reload app code (keep debugging)",
    toolbarBrowserDebugReactivate: "Reconnect existing debug link",
    toolbarBrowserDebugDisableNow: "Disable browser debugging",
    toolbarRelativeAgeNow: "now",
    toolbarRelativeAgePast: `${params?.age ?? ""} ago`,
    toolbarPositionAge: `at ${params?.age ?? ""}`,
    toolbarPositionAgeAria: "Transcript position age",
    toolbarLastActivityAria: "Session last activity",
    toolbarLastActivityAge: `Last activity ${params?.age ?? ""}`,
    toolbarProviderRuntimeAria: `Provider runtime status: ${
      params?.summary ?? ""
    }`,
    fileViewerController: `File viewer: ${params?.name ?? ""}`,
    fileViewerMinimizeNamed: `Minimize file viewer: ${params?.name ?? ""}`,
    fileViewerRestore: `Restore file viewer: ${params?.name ?? ""}`,
    fileViewerClose: `Close file viewer: ${params?.name ?? ""}`,
    sessionViewerController: `Detail view: ${params?.name ?? ""}`,
    sessionViewerMinimizeNamed: `Minimize detail view: ${params?.name ?? ""}`,
    sessionViewerRestore: `Restore detail view: ${params?.name ?? ""}`,
    sessionViewerClose: `Close detail view: ${params?.name ?? ""}`,
  };
  return translations[key] ?? key;
}) as MessageInputToolbarViewProps["t"];

const shortcutsControl: MessageInputToolbarViewProps["shortcutsControl"] = {
  open: false,
  isearchScope: null,
  setOpen: () => {},
  settingsOpen: false,
  setSettingsOpen: () => {},
  hasDualActions: false,
  enterActionKind: "send",
  canSwapEnterAction: false,
  queueShortcutLabel: "Queue while agent runs",
};

function renderToolbarView(
  thinkingControl: Omit<
    NonNullable<MessageInputToolbarViewProps["thinkingControl"]>,
    "showThinking" | "onSetShowThinking"
  >,
) {
  const control: NonNullable<MessageInputToolbarViewProps["thinkingControl"]> =
    {
      showThinking: "default",
      onSetShowThinking: () => {},
      ...thinkingControl,
    };
  render(
    <MessageInputToolbarView
      t={toolbarT}
      visibility={toolbarVisibility}
      attachmentControl={{ attachmentCount: 0 }}
      thinkingControl={control}
      shortcutsControl={shortcutsControl}
      actionsControl={{}}
    />,
  );
}

describe("MessageInputToolbarView", () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    mockVoiceToggle.mockReset();
    window.localStorage.clear();
    window.localStorage.setItem(UI_KEYS.tooltipMode, "themed");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("opens explicit thinking choices from the toolbar button", () => {
    const onSetMode = vi.fn();
    renderToolbarView({
      mode: "off",
      level: "high",
      effortOptions: [
        { value: "low", label: "Low", description: "Fastest responses" },
        { value: "high", label: "High", description: "Deep reasoning" },
      ],
      onSetMode,
      onSetEffort: vi.fn(),
      onToggleEnabled: vi.fn(),
    });

    const button = screen.getByRole("button", {
      name: /Click to choose/i,
    });
    expect(button.textContent).toContain("Off");

    fireEvent.click(button);

    expect(screen.getByRole("menu")).toBeDefined();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Auto" }));

    expect(onSetMode).toHaveBeenCalledWith("auto");
  });

  it("sets toolbar effort choices through Thinking On", () => {
    const onSetMode = vi.fn();
    const onSetEffort = vi.fn();
    renderToolbarView({
      mode: "auto",
      level: "high",
      effortOptions: [
        { value: "high", label: "High", description: "Deep reasoning" },
        {
          value: "xhigh",
          label: "Extra High",
          description: "Extra-high reasoning",
        },
      ],
      onSetMode,
      onSetEffort,
      onToggleEnabled: vi.fn(),
    });

    fireEvent.click(screen.getByRole("button", { name: /Click to choose/i }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Extra High" }));

    expect(onSetEffort).toHaveBeenCalledWith("xhigh");
    expect(onSetMode).toHaveBeenCalledWith("on");
  });

  it("uses the thinking secondary gesture as an off/on toggle", () => {
    const onToggleEnabled = vi.fn();
    renderToolbarView({
      mode: "auto",
      level: "high",
      effortOptions: [
        { value: "high", label: "High", description: "Deep reasoning" },
      ],
      onSetMode: vi.fn(),
      onSetEffort: vi.fn(),
      onToggleEnabled,
    });

    fireEvent.contextMenu(
      screen.getByRole("button", { name: /right-click or long-press/i }),
    );

    expect(onToggleEnabled).toHaveBeenCalledTimes(1);
  });

  it("floats freshness and position age over the composer when compact, even with session status disabled", () => {
    const nowMs = new Date("2026-04-26T12:06:00.000Z").getTime();
    const { container } = render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={toolbarVisibility}
        isCompactStatusMode={true}
        attachmentControl={{ attachmentCount: 0 }}
        statusControl={{
          // Mirrors the parent when sessionStatus is off: inline gates false,
          // but the ages are present and float in compact mode.
          showToolbarStatus: false,
          showLivenessChip: false,
          livenessDisplay: null,
          livenessSummary: null,
          nowMs,
          showLastActivityChip: false,
          showLastActivityPrefix: false,
          lastActivityMs: nowMs - 6 * 60 * 1000,
          lastActivityIsPast: true,
          positionTimestampMs: nowMs - 10 * 60 * 1000,
          showPositionTimestamp: false,
          hasPositionAge: true,
          hasLastActivityAge: true,
        }}
        shortcutsControl={shortcutsControl}
        actionsControl={{}}
      />,
    );

    expect(screen.getByText("at 10m ago")).toBeTruthy();
    expect(screen.getByText("6m ago")).toBeTruthy();
    // The decoupled float carries only the ages, never the liveness chip.
    expect(
      container.querySelector("[data-composer-liveness-status]"),
    ).toBeNull();
  });

  it("floats the freshness/position age over the composer even when not compact if session status is disabled", () => {
    // Wide screen + Session Status toggle off: the ages still float (same as
    // narrow), instead of vanishing. Matches the all-widths-when-disabled rule.
    const nowMs = new Date("2026-04-26T12:06:00.000Z").getTime();
    const { container } = render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={toolbarVisibility}
        isCompactStatusMode={false}
        attachmentControl={{ attachmentCount: 0 }}
        statusControl={{
          showToolbarStatus: false,
          showLivenessChip: false,
          livenessDisplay: null,
          livenessSummary: null,
          nowMs,
          showLastActivityChip: false,
          showLastActivityPrefix: false,
          lastActivityMs: nowMs - 6 * 60 * 1000,
          lastActivityIsPast: true,
          positionTimestampMs: nowMs - 10 * 60 * 1000,
          showPositionTimestamp: false,
          hasPositionAge: true,
          hasLastActivityAge: true,
        }}
        shortcutsControl={shortcutsControl}
        actionsControl={{}}
      />,
    );

    expect(screen.getByText("at 10m ago")).toBeTruthy();
    expect(screen.getByText("6m ago")).toBeTruthy();
    // Still the floating presentation (not the inline row) and ages only.
    expect(container.querySelector("[data-status-floats]")).toBeTruthy();
    expect(
      container.querySelector("[data-composer-liveness-status]"),
    ).toBeNull();
  });

  it("keeps the liveness chip out of the float even when it would show inline", () => {
    // Compact + sessionStatus on: the parent still asks for the liveness
    // chip, but the float carries only the two ages — floated, the liveness
    // time degrades to a context-free "now" pill over the composer.
    const nowMs = new Date("2026-04-26T12:06:00.000Z").getTime();
    const { container } = render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={toolbarVisibility}
        isCompactStatusMode={true}
        attachmentControl={{ attachmentCount: 0 }}
        statusControl={{
          showToolbarStatus: true,
          showLivenessChip: true,
          livenessDisplay: {
            prefix: "Verified progress",
            timestampMs: nowMs - 30_000,
            tone: "ok",
            title: "status: verified-progressing",
          },
          livenessSummary: "Verified progress now",
          nowMs,
          showLastActivityChip: true,
          showLastActivityPrefix: false,
          lastActivityMs: nowMs - 6 * 60 * 1000,
          lastActivityIsPast: true,
          positionTimestampMs: nowMs - 10 * 60 * 1000,
          showPositionTimestamp: true,
          hasPositionAge: true,
          hasLastActivityAge: true,
        }}
        shortcutsControl={shortcutsControl}
        actionsControl={{}}
      />,
    );

    expect(
      container.querySelector("[data-composer-liveness-status]"),
    ).toBeNull();
    expect(screen.queryByText("now")).toBeNull();
    expect(screen.getByText("at 10m ago")).toBeTruthy();
    expect(screen.getByText("6m ago")).toBeTruthy();
  });

  it("shows provider runtime status in the compact status float", () => {
    const nowMs = new Date("2026-04-26T12:06:00.000Z").getTime();
    const { container } = render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={toolbarVisibility}
        isCompactStatusMode={true}
        attachmentControl={{ attachmentCount: 0 }}
        statusControl={{
          showToolbarStatus: true,
          showLivenessChip: false,
          livenessDisplay: null,
          livenessSummary: null,
          providerRuntimeDisplay: {
            label: "Claude rate limited",
            summary: "Claude rate limited - retry at 5:20 PM",
            retryAtMs: nowMs + 60_000,
            tone: "warn",
            title: "Claude rate limited",
          },
          nowMs,
          showLastActivityChip: false,
          showLastActivityPrefix: false,
          lastActivityMs: null,
          lastActivityIsPast: false,
          positionTimestampMs: null,
          showPositionTimestamp: false,
          hasPositionAge: false,
          hasLastActivityAge: false,
        }}
        shortcutsControl={shortcutsControl}
        actionsControl={{}}
      />,
    );

    expect(
      screen.getByText("Claude rate limited - retry at 5:20 PM"),
    ).toBeTruthy();
    expect(
      container.querySelector("[data-composer-provider-runtime-status]"),
    ).toBeTruthy();
    expect(
      container.querySelector("[data-composer-liveness-status]"),
    ).toBeNull();
  });

  it("retains Hide in the attachment share menu on right-click", () => {
    const onHideControl = vi.fn();
    render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={{ ...toolbarVisibility, attachments: true }}
        attachmentControl={{
          canAttach: true,
          attachmentCount: 0,
          onAttachClick: vi.fn(),
        }}
        shortcutsControl={shortcutsControl}
        actionsControl={{}}
        onHideControl={onHideControl}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: /Attach files/ }));

    expect(
      screen.getByRole("menu", { name: "Share to session" }).textContent,
    ).toContain("Attach files");
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide" }));
    expect(onHideControl).toHaveBeenCalledWith("attachments");
  });

  it("keeps the project queue toolbar action hidden by visibility", () => {
    render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={{ ...toolbarVisibility, projectQueue: false }}
        attachmentControl={{ attachmentCount: 0 }}
        shortcutsControl={shortcutsControl}
        actionsControl={{
          send: {
            onSend: vi.fn(),
            canSend: true,
            primaryActionKind: "send",
            primaryActionLabel: "Send",
            tooltip: "Send",
            icon: "↑",
          },
          projectQueue: {
            onProjectQueue: vi.fn(),
            canSend: true,
            tooltip: "Project Queue",
          },
        }}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Queue for Project Queue" }),
    ).toBe(null);
  });

  it("shows the Now steering toggle only when the provider has a now lane", () => {
    const renderSteerToolbar = (showSteerNowMode: boolean) =>
      render(
        <MessageInputToolbarView
          t={toolbarT}
          visibility={toolbarVisibility}
          attachmentControl={{ attachmentCount: 0 }}
          shortcutsControl={{
            open: false,
            isearchScope: null,
            setOpen:
              vi.fn() as unknown as MessageInputToolbarViewProps["shortcutsControl"]["setOpen"],
            settingsOpen: false,
            setSettingsOpen:
              vi.fn() as unknown as MessageInputToolbarViewProps["shortcutsControl"]["setSettingsOpen"],
            hasDualActions: true,
            enterActionKind: "steer",
            canSwapEnterAction: true,
            queueShortcutLabel: "Queue while agent runs",
          }}
          actionsControl={{
            send: {
              onSteer: vi.fn(),
              canSend: true,
              primaryActionKind: "steer",
              primaryActionLabel: "Steer",
              tooltip: "Steer current turn",
              icon: "↗",
              showSteerNowMode,
              steerNowEnabled: true,
              onToggleSteerNow: vi.fn(),
              queue: {
                onQueue: vi.fn(),
                hasDualActions: true,
                queueTooltip: "Queue",
              },
            },
          }}
        />,
      );

    // Codex and other steering providers have no "now" lane, so the toggle
    // would change nothing there and must stay hidden.
    const withoutLane = renderSteerToolbar(false);
    expect(screen.queryByRole("checkbox", { name: "Steer now" })).toBe(null);
    withoutLane.unmount();

    renderSteerToolbar(true);
    expect(screen.getByRole("checkbox", { name: "Steer now" })).toBeDefined();
  });

  it("renders the project queue toolbar action when visible", () => {
    const onProjectQueue = vi.fn();
    const onProjectQueueNewSession = vi.fn();
    render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={{ ...toolbarVisibility, projectQueue: true }}
        attachmentControl={{ attachmentCount: 0 }}
        shortcutsControl={shortcutsControl}
        actionsControl={{
          send: {
            onSend: vi.fn(),
            canSend: true,
            primaryActionKind: "send",
            primaryActionLabel: "Send",
            tooltip: "Send",
            icon: "↑",
          },
          projectQueue: {
            onProjectQueue,
            onProjectQueueNewSession,
            canSend: true,
            tooltip: "Project Queue",
            newSessionTooltip: "New-session Project Queue",
          },
        }}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Queue for Project Queue" }),
    );

    expect(onProjectQueue).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("button", {
        name: "Queue as new session for Project Queue",
      }),
    ).toBe(null);
    expect(onProjectQueueNewSession).not.toHaveBeenCalled();
  });

  it("renders the new-session Project Queue shortcut only when opted in", () => {
    const onProjectQueue = vi.fn();
    const onProjectQueueNewSession = vi.fn();
    render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={{
          ...toolbarVisibility,
          projectQueue: false,
          projectQueueNewSessionShortcut: true,
        }}
        attachmentControl={{ attachmentCount: 0 }}
        shortcutsControl={shortcutsControl}
        actionsControl={{
          send: {
            onSend: vi.fn(),
            canSend: true,
            primaryActionKind: "send",
            primaryActionLabel: "Send",
            tooltip: "Send",
            icon: "↑",
          },
          projectQueue: {
            onProjectQueue,
            onProjectQueueNewSession,
            canSend: true,
            tooltip: "Project Queue",
            newSessionTooltip: "New-session Project Queue",
          },
        }}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Queue for Project Queue" }),
    ).toBe(null);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Queue as new session for Project Queue",
      }),
    );
    expect(onProjectQueue).not.toHaveBeenCalled();
    expect(onProjectQueueNewSession).toHaveBeenCalledTimes(1);
  });

  it("keeps the render mode toolbar action hidden by visibility", () => {
    render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={{ ...toolbarVisibility, renderMode: false }}
        attachmentControl={{ attachmentCount: 0 }}
        renderModeControl={{
          state: "rendered",
          title: "Show source",
          onToggle: vi.fn(),
        }}
        shortcutsControl={shortcutsControl}
        actionsControl={{}}
      />,
    );

    expect(screen.queryByRole("button", { name: "Show source" })).toBe(null);
  });

  it("renders context usage as passive status chrome", () => {
    const { container } = render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={{ ...toolbarVisibility, contextUsage: true }}
        attachmentControl={{ attachmentCount: 0 }}
        shortcutsControl={shortcutsControl}
        actionsControl={{
          contextUsage: {
            inputTokens: 42_000,
            percentage: 42,
            contextWindow: 100_000,
          },
        }}
      />,
    );

    const indicator = container.querySelector("[data-context-usage-indicator]");
    expect(indicator).toBeTruthy();
    expect(indicator?.closest("button")).toBe(null);
  });

  it("renders the active waveform behind the toolbar's left and center span", () => {
    const { container } = render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={toolbarVisibility}
        speechWaveformActive
        attachmentControl={{ attachmentCount: 0 }}
        shortcutsControl={shortcutsControl}
        actionsControl={{}}
      />,
    );

    const toolbar = container.querySelector("[data-message-input-toolbar]");
    const waveform = container.querySelector("[data-composer-speech-waveform]");
    expect(waveform).toBeTruthy();
    expect(
      waveform?.parentElement?.hasAttribute("data-message-input-left"),
    ).toBe(false);
    expect(
      waveform?.parentElement?.querySelector("[data-message-input-left]"),
    ).toBeTruthy();
    expect(toolbar?.contains(waveform)).toBe(true);
    expect(
      toolbar?.getAttribute("data-waveform-button-background-opacity"),
    ).toBe("70");
    expect(
      (toolbar as HTMLElement).style.getPropertyValue(
        "--waveform-control-surface-opacity",
      ),
    ).toBe("70%");
  });

  it("renders the file viewer controller in the toolbar center gap", async () => {
    const close = vi.fn();
    const minimize = vi.fn();
    const restore = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const { container } = render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={{
          ...toolbarVisibility,
          contextUsage: true,
          microphone: true,
        }}
        fileViewerController={{
          close,
          closeAction: { label: "fileViewerClose", run: close },
          filePath: "/workspace/docs/guide.md",
          id: "viewer-1",
          kind: "file",
          sessionId: "session-1",
          label: "/workspace/docs/guide.md:12",
          lineSuffix: ":12",
          minimize,
          minimized: true,
          restore,
        }}
        speechWaveformActive
        waveformButtonBackgroundOpacityPercent={35}
        speechControl={{
          showMethodSelector: false,
          methodOptions: [],
          selectedMethod: "browser-native",
          onMethodChange: vi.fn(),
          voiceButton: { kind: "preview" },
        }}
        attachmentControl={{ attachmentCount: 0 }}
        shortcutsControl={shortcutsControl}
        actionsControl={{
          contextUsage: {
            inputTokens: 42_000,
            percentage: 42,
            contextWindow: 100_000,
          },
          send: {
            onSend: vi.fn(),
            canSend: true,
            primaryActionKind: "send",
            primaryActionLabel: "Send",
            tooltip: "Send",
            icon: "↑",
          },
        }}
      />,
    );

    const controller = screen.getByRole("group", {
      name: "File viewer: /workspace/docs/guide.md:12",
    });
    const slot = container.querySelector(
      '[data-file-viewer-controller-slot="true"]',
    );
    expect(slot?.parentElement?.parentElement).toBe(
      container.querySelector("[data-message-input-toolbar]"),
    );
    expect(
      slot?.previousElementSibling?.hasAttribute("data-message-input-left"),
    ).toBe(true);
    expect(controller.querySelector("bdi")?.textContent).toBe(
      "/workspace/docs/guide.md",
    );
    expect(controller.textContent).toContain(":12");
    expect(
      (controller as HTMLElement).style.getPropertyValue(
        "--waveform-control-surface-opacity",
      ),
    ).toBe("35%");
    const inlineContext = container.querySelector(
      "[data-message-input-actions] [data-context-toolbar-control]",
    );
    expect(inlineContext?.getAttribute("data-session-toolbar-priority")).toBe(
      "last",
    );
    const restoreButton = screen.getByRole("button", {
      name: "Restore file viewer: /workspace/docs/guide.md:12",
    });
    fireEvent.contextMenu(restoreButton);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("/workspace/docs/guide.md");
    });
    expect(restore).not.toHaveBeenCalled();
    fireEvent.click(restoreButton);
    expect(restore).toHaveBeenCalledTimes(1);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Close file viewer: /workspace/docs/guide.md:12",
      }),
    );
    expect(close).toHaveBeenCalledTimes(1);
    expect(minimize).not.toHaveBeenCalled();
  });

  it("parks an open file viewer before running a toolbar action", () => {
    const minimize = vi.fn();
    render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={{ ...toolbarVisibility, microphone: true }}
        fileViewerController={{
          close: vi.fn(),
          filePath: "/workspace/docs/guide.md",
          id: "viewer-1",
          kind: "file",
          sessionId: "session-1",
          label: "/workspace/docs/guide.md:12",
          lineSuffix: ":12",
          minimize,
          minimized: false,
          restore: vi.fn(),
        }}
        speechControl={{
          showMethodSelector: false,
          methodOptions: [],
          selectedMethod: "browser-native",
          onMethodChange: vi.fn(),
          voiceButton: {
            kind: "live",
            ref: { current: null },
            onTranscript: () => undefined,
            onInterimTranscript: vi.fn(),
            speechMethod: "browser-native",
          },
        }}
        attachmentControl={{ attachmentCount: 0 }}
        shortcutsControl={shortcutsControl}
        actionsControl={{}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "voice" }));

    expect(minimize).toHaveBeenCalledTimes(1);
    expect(mockVoiceToggle).toHaveBeenCalledTimes(1);
    expect(minimize.mock.invocationCallOrder[0]).toBeLessThan(
      mockVoiceToggle.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("renders activity viewer minimize and close controls in the same dock", () => {
    const close = vi.fn();
    const minimize = vi.fn();
    render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={toolbarVisibility}
        fileViewerController={{
          close,
          closeAction: { label: "sessionViewerClose", run: close },
          id: "activity-1",
          kind: "panel",
          sessionId: "session-1",
          label: "Bash Command",
          briefLabel: "Bash",
          minimize,
          minimized: false,
          restore: vi.fn(),
        }}
        attachmentControl={{ attachmentCount: 0 }}
        shortcutsControl={shortcutsControl}
        actionsControl={{}}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Minimize detail view: Bash Command",
      }),
    );
    expect(minimize).toHaveBeenCalledTimes(1);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Close detail view: Bash Command",
      }),
    );
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("uses only the custom tooltip on the primary send action", () => {
    const { container } = render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={toolbarVisibility}
        attachmentControl={{ attachmentCount: 0 }}
        shortcutsControl={{
          open: false,
          isearchScope: null,
          setOpen:
            vi.fn() as unknown as MessageInputToolbarViewProps["shortcutsControl"]["setOpen"],
          settingsOpen: false,
          setSettingsOpen:
            vi.fn() as unknown as MessageInputToolbarViewProps["shortcutsControl"]["setSettingsOpen"],
          hasDualActions: false,
          enterActionKind: "steer",
          canSwapEnterAction: false,
          queueShortcutLabel: "Queue while agent runs",
        }}
        actionsControl={{
          send: {
            onSend: vi.fn(),
            canSend: true,
            primaryActionKind: "steer",
            primaryActionLabel: "Steer current turn",
            tooltip: "Steer current turn\nEnter",
            icon: "↗",
          },
        }}
      />,
    );

    const button = screen.getByRole("button", { name: "Steer current turn" });
    expect(button.getAttribute("data-tooltip")).toBe(
      "Steer current turn\nEnter",
    );
    expect(button.getAttribute("title")).toBe(null);
    expect(container.querySelector("[data-send-button-with-help]")).toBe(
      button,
    );
  });

  it("uses only the browser title on the primary send action in native mode", () => {
    window.localStorage.setItem(UI_KEYS.tooltipMode, "native");
    render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={toolbarVisibility}
        attachmentControl={{ attachmentCount: 0 }}
        shortcutsControl={{
          open: false,
          isearchScope: null,
          setOpen:
            vi.fn() as unknown as MessageInputToolbarViewProps["shortcutsControl"]["setOpen"],
          settingsOpen: false,
          setSettingsOpen:
            vi.fn() as unknown as MessageInputToolbarViewProps["shortcutsControl"]["setSettingsOpen"],
          hasDualActions: false,
          enterActionKind: "steer",
          canSwapEnterAction: false,
          queueShortcutLabel: "Queue while agent runs",
        }}
        actionsControl={{
          send: {
            onSend: vi.fn(),
            canSend: true,
            primaryActionKind: "steer",
            primaryActionLabel: "Steer current turn",
            tooltip: "Steer current turn\nEnter",
            icon: "↗",
          },
        }}
      />,
    );

    const button = screen.getByRole("button", { name: "Steer current turn" });
    expect(button.getAttribute("title")).toBe("Steer current turn\nEnter");
    expect(button.getAttribute("data-tooltip")).toBeNull();
  });

  it("opens a bottom-row overflow strip for lower-priority controls", async () => {
    const onRenderToggle = vi.fn();
    const onBrowserDebugToggle = vi.fn();
    const onBrowserDebugReactivate = vi.fn();
    const onBrowserDebugReload = vi.fn();
    const setShortcutsOpen = vi.fn();
    const onBtwClick = vi.fn();
    const onToggleSteerNow = vi.fn();
    const onProjectQueue = vi.fn();

    const { container } = render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={{
          ...toolbarVisibility,
          thinkingToggle: false,
          renderMode: true,
          browserDebug: true,
          shortcutsHelp: true,
          contextUsage: true,
          btw: true,
          projectQueue: true,
        }}
        priority={{
          ...DEFAULT_SESSION_TOOLBAR_PRIORITY,
          contextUsage: "first",
          browserDebug: "first",
          btw: "first",
          steerNow: "first",
          projectQueue: "first",
        }}
        attachmentControl={{ attachmentCount: 0 }}
        renderModeControl={{
          state: "mixed",
          title: "Toggle rendered output",
          onToggle: onRenderToggle,
        }}
        browserDebugControl={{
          active: true,
          connected: true,
          remainingFraction: 0.5,
          performanceLabel: "max 84ms · long 2",
          title: "Disable browser debugging",
          onToggle: onBrowserDebugToggle,
          onReactivate: onBrowserDebugReactivate,
          onReload: onBrowserDebugReload,
        }}
        shortcutsControl={{
          open: false,
          isearchScope: null,
          setOpen:
            setShortcutsOpen as unknown as MessageInputToolbarViewProps["shortcutsControl"]["setOpen"],
          settingsOpen: false,
          setSettingsOpen:
            vi.fn() as unknown as MessageInputToolbarViewProps["shortcutsControl"]["setSettingsOpen"],
          hasDualActions: false,
          enterActionKind: "send",
          canSwapEnterAction: false,
          queueShortcutLabel: "Queue while agent runs",
        }}
        actionsControl={{
          contextUsage: {
            inputTokens: 42_000,
            percentage: 42,
            contextWindow: 100_000,
          },
          btw: {
            onClick: onBtwClick,
            pressed: false,
            mode: "start",
            title: "Start /btw aside",
          },
          projectQueue: {
            onProjectQueue,
            canSend: true,
            tooltip: "Queue for Project Queue",
          },
          send: {
            onSend: vi.fn(),
            canSend: true,
            primaryActionKind: "send",
            primaryActionLabel: "Send",
            tooltip: "Send",
            icon: "↑",
            showSteerNowMode: true,
            steerNowEnabled: false,
            onToggleSteerNow,
          },
        }}
      />,
    );

    const overflow = screen.getByRole("button", {
      name: "More toolbar controls",
    });
    expect(screen.getByText("max 84ms · long 2")).toBeTruthy();
    expect(overflow.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();

    await waitFor(() =>
      expect(
        container.querySelector('[data-browser-debug-context-menu="true"]'),
      ).toBeTruthy(),
    );
    fireEvent.contextMenu(
      container.querySelector('[data-browser-debug-context-menu="true"]')!,
    );
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: "Reload app code (keep debugging)",
      }),
    );
    expect(onBrowserDebugReload).toHaveBeenCalledTimes(1);
    expect(onBrowserDebugReactivate).not.toHaveBeenCalled();

    fireEvent.click(overflow);

    expect(overflow.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.click(screen.getAllByLabelText("Toggle rendered output").at(-1)!);
    fireEvent.click(
      screen.getAllByLabelText("Disable browser debugging").at(-1)!,
    );
    fireEvent.click(
      screen.getAllByLabelText("Session keyboard shortcuts").at(-1)!,
    );
    fireEvent.click(screen.getAllByLabelText("Start /btw aside").at(-1)!);
    fireEvent.click(screen.getAllByLabelText("Steer now").at(-1)!);
    fireEvent.click(
      screen.getAllByLabelText("Queue for Project Queue").at(-1)!,
    );

    expect(onRenderToggle).toHaveBeenCalledTimes(1);
    expect(onBrowserDebugToggle).toHaveBeenCalledTimes(1);
    expect(setShortcutsOpen).toHaveBeenCalledTimes(1);
    expect(onBtwClick).toHaveBeenCalledTimes(1);
    expect(onToggleSteerNow).toHaveBeenCalledTimes(1);
    expect(onProjectQueue).toHaveBeenCalledTimes(1);
    expect(
      container.querySelectorAll(
        "[data-composer-bottom-overflow-menu] [data-context-toolbar-control]",
      ),
    ).toHaveLength(1);
  });

  it("renders synthetic done with its centered transparent control style", () => {
    const onDone = vi.fn();
    render(
      <MessageInputToolbarView
        t={toolbarT}
        visibility={{ ...toolbarVisibility, syntheticDone: true }}
        attachmentControl={{ attachmentCount: 0 }}
        doneControl={{ onDone, title: "Close focused aside" }}
        shortcutsControl={shortcutsControl}
        actionsControl={{}}
      />,
    );

    const button = screen.getByTestId("synthetic-done-toolbar-button");
    expect(button.className).toContain("doneButton");
    expect(button.getAttribute("aria-label")).toBe("Close focused aside");
    fireEvent.click(button);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("relaxes bottom-row overflow when visible controls shrink", () => {
    const originalResizeObserver = window.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | null = null;
    class CapturingResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }
      observe() {}
      disconnect() {}
    }
    Object.defineProperty(window, "ResizeObserver", {
      configurable: true,
      value: CapturingResizeObserver,
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
      const hidden = element.classList.contains(toolbarStyles.overflowHidden!);
      return {
        display: hidden ? "none" : "block",
        position: "static",
        columnGap: "0px",
        gap: "0px",
      } as CSSStyleDeclaration;
    });
    const rect = (width: number): DOMRect =>
      ({
        top: 0,
        bottom: 32,
        left: 0,
        right: width,
        width,
        height: 32,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function getToolbarTestRect(this: HTMLElement) {
        if (this.hasAttribute("data-message-input-toolbar")) return rect(100);
        if (
          this.hasAttribute("data-message-input-left") ||
          this.hasAttribute("data-message-input-actions")
        ) {
          return rect(1);
        }
        if (this.hasAttribute("data-composer-bottom-overflow")) return rect(24);
        if (this.hasAttribute("data-attach-button")) return rect(80);
        if (this.hasAttribute("data-send-button-with-help")) return rect(40);
        if (
          this.classList.contains(
            toolbarStyles.composerBottomOverflowInline!,
          ) &&
          this.querySelector("[data-mode-selector-container]")
        ) {
          return rect(40);
        }
        return rect(0);
      },
    );

    const renderMeasuredToolbar = (showAttachments: boolean) => (
      <MessageInputToolbarView
        t={toolbarT}
        visibility={{
          ...toolbarVisibility,
          modeSelector: true,
          attachments: showAttachments,
          steerNow: false,
          thinkingToggle: false,
        }}
        modeControl={{
          mode: "default",
          onModeChange: vi.fn(),
          modes: ["default"],
        }}
        attachmentControl={{ attachmentCount: 0, canAttach: true }}
        shortcutsControl={shortcutsControl}
        actionsControl={{
          send: {
            onSend: vi.fn(),
            canSend: true,
            primaryActionKind: "send",
            primaryActionLabel: "Send",
            tooltip: "Send",
            icon: "↑",
          },
        }}
      />
    );
    const resizeEntry = (target: Element, width: number): ResizeObserverEntry =>
      ({
        target,
        contentRect: { width } as DOMRectReadOnly,
        borderBoxSize: [],
        contentBoxSize: [],
        devicePixelContentBoxSize: [],
      }) as ResizeObserverEntry;

    try {
      const { container, rerender } = render(renderMeasuredToolbar(true));
      const toolbar = () =>
        container.querySelector("[data-message-input-toolbar]") as HTMLElement;
      act(() => {
        resizeCallback?.([resizeEntry(toolbar(), 100)], {} as ResizeObserver);
      });
      expect(toolbar().getAttribute("data-overflow-tier")).toBe("early");

      rerender(renderMeasuredToolbar(false));
      act(() => {
        resizeCallback?.([resizeEntry(toolbar(), 100)], {} as ResizeObserver);
      });

      expect(toolbar().getAttribute("data-overflow-tier")).toBe("none");
    } finally {
      Object.defineProperty(window, "ResizeObserver", {
        configurable: true,
        value: originalResizeObserver,
      });
    }
  });
});
