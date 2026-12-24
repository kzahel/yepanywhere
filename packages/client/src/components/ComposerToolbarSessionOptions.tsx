import type { SlashCommand } from "@yep-anywhere/shared";
import type {
  SessionToolbarVisibility,
  SessionToolbarVisibilityKey,
} from "../hooks/useSessionToolbarPresence";
import type { useI18n } from "../i18n";
import type { PermissionMode } from "../types";
import { AttachmentButton } from "./AttachmentButton";
import attachStyles from "./AttachmentButton.module.css";
import {
  LazyBrowserDebugToolbarButton,
  type ToolbarBrowserDebugControl,
} from "./ComposerToolbarBrowserDebug";
import type { ToolbarControlPlacement } from "./composerToolbarPlacement";
import { ConversationViewIcon } from "./ConversationViewIcon";
import toolbarModuleStyles from "./MessageInputToolbar.module.css";
import { ModeSelector } from "./ModeSelector";
import { SlashCommandButton } from "./SlashCommandButton";
import {
  ThinkingToolbarControl,
  type ToolbarThinkingControl,
} from "./ThinkingToolbarControl";
import { RenderModeGlyph } from "./ui/RenderModeGlyph";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

type ToolbarRenderModeState = "rendered" | "source" | "mixed";

export interface ToolbarModeControl {
  mode: PermissionMode;
  onModeChange: (mode: PermissionMode) => void;
  modes?: readonly PermissionMode[];
  changesApplyNextTurn?: boolean;
  modeChangePending?: boolean;
}

export interface ToolbarAttachmentControl {
  onAttachmentPanel?: () => void;
  onRecordAudioMemo?: () => void;
  canAttach?: boolean;
  attachmentCount: number;
  onAttachClick?: () => void;
}

export interface ToolbarSlashControl {
  commands: SlashCommand[];
  onSelectCommand: (command: SlashCommand) => void;
  disabled?: boolean;
}

export interface ToolbarRenderModeControl {
  state: ToolbarRenderModeState;
  title: string;
  onToggle: () => void;
}

export interface ToolbarConversationViewControl {
  enabled: boolean;
  title: string;
  onToggle: () => void;
}

export interface ToolbarDoneControl {
  onDone: () => void;
  title: string;
}

/** The session controls drawn both inline and in the overflow menu. */
export interface ToolbarSessionOptionControls {
  t: ToolbarTranslate;
  visibility: SessionToolbarVisibility;
  onHideControl?: (key: SessionToolbarVisibilityKey) => void;
  modeControl?: ToolbarModeControl | null;
  attachmentControl: ToolbarAttachmentControl;
  slashControl?: ToolbarSlashControl | null;
  thinkingControl?: ToolbarThinkingControl | null;
  renderModeControl?: ToolbarRenderModeControl | null;
  conversationViewControl?: ToolbarConversationViewControl | null;
  browserDebugControl?: ToolbarBrowserDebugControl | null;
  doneControl?: ToolbarDoneControl | null;
}

export function ToolbarDoneIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="m8 12 2.5 2.5L16 9" />
    </svg>
  );
}

export function ToolbarSessionOptions({
  t,
  visibility,
  onHideControl,
  modeControl,
  attachmentControl,
  slashControl,
  thinkingControl,
  renderModeControl,
  conversationViewControl,
  browserDebugControl,
  doneControl,
  toolbarControlMarker,
  inlineTierClass,
}: ToolbarSessionOptionControls &
  Pick<ToolbarControlPlacement, "toolbarControlMarker" | "inlineTierClass">) {
  return (
    <>
      {visibility.modeSelector && modeControl && (
        <span
          className={inlineTierClass("modeSelector")}
          {...toolbarControlMarker("modeSelector")}
        >
          <ModeSelector
            mode={modeControl.mode}
            onModeChange={modeControl.onModeChange}
            modes={modeControl.modes}
            changesApplyNextTurn={modeControl.changesApplyNextTurn}
            modeChangePending={modeControl.modeChangePending}
          />
        </span>
      )}
      {visibility.attachments && (
        <AttachmentButton
          className={inlineTierClass("attachments", attachStyles.attachButton)}
          onFiles={attachmentControl.onAttachClick}
          onMemo={attachmentControl.onRecordAudioMemo}
          onPanel={attachmentControl.onAttachmentPanel}
          onHide={
            onHideControl ? () => onHideControl("attachments") : undefined
          }
          disabled={!attachmentControl.canAttach}
          count={attachmentControl.attachmentCount}
        />
      )}
      {visibility.slashMenu && slashControl && (
        <span
          className={inlineTierClass("slashMenu")}
          {...toolbarControlMarker("slashMenu")}
        >
          <SlashCommandButton
            commands={slashControl.commands}
            onSelectCommand={slashControl.onSelectCommand}
            disabled={slashControl.disabled}
          />
        </span>
      )}
      {visibility.thinkingToggle && thinkingControl && (
        <span
          className={inlineTierClass("thinkingToggle")}
          {...toolbarControlMarker("thinkingToggle", true)}
        >
          <ThinkingToolbarControl control={thinkingControl} t={t} />
        </span>
      )}
      {visibility.renderMode && renderModeControl && (
        <button
          type="button"
          {...toolbarControlMarker("renderMode")}
          className={inlineTierClass(
            "renderMode",
            toolbarModuleStyles.renderModeToolbarButton,
            renderModeControl.state === "rendered"
              ? toolbarModuleStyles["is-rendered"]
              : renderModeControl.state === "mixed"
                ? toolbarModuleStyles["is-mixed"]
                : "",
          )}
          onClick={renderModeControl.onToggle}
          title={renderModeControl.title}
          aria-label={renderModeControl.title}
          aria-pressed={
            renderModeControl.state === "mixed"
              ? "mixed"
              : renderModeControl.state === "rendered"
          }
        >
          <RenderModeGlyph />
        </button>
      )}
      {visibility.conversationView && conversationViewControl && (
        <button
          type="button"
          {...toolbarControlMarker("conversationView")}
          data-conversation-view-toolbar-button
          className={inlineTierClass(
            "conversationView",
            toolbarModuleStyles.conversationViewToolbarButton,
            conversationViewControl.enabled ? toolbarModuleStyles.active : "",
          )}
          onClick={conversationViewControl.onToggle}
          title={conversationViewControl.title}
          aria-label={conversationViewControl.title}
          aria-pressed={conversationViewControl.enabled}
        >
          <ConversationViewIcon />
        </button>
      )}
      {visibility.browserDebug && browserDebugControl && (
        <LazyBrowserDebugToolbarButton
          t={t}
          control={browserDebugControl}
          dataAttributes={toolbarControlMarker("browserDebug", true)}
          className={[
            inlineTierClass("browserDebug"),
            toolbarModuleStyles.browserDebugButton,
            browserDebugControl.active
              ? toolbarModuleStyles.browserDebugButtonActive
              : "",
          ]
            .filter(Boolean)
            .join(" ")}
        />
      )}

      {visibility.syntheticDone && doneControl && (
        <button
          type="button"
          {...toolbarControlMarker("syntheticDone")}
          className={`${inlineTierClass("syntheticDone")} ${toolbarModuleStyles.doneButton}`}
          onClick={doneControl.onDone}
          title={doneControl.title}
          aria-label={doneControl.title}
          data-testid="synthetic-done-toolbar-button"
        >
          <ToolbarDoneIcon />
        </button>
      )}
    </>
  );
}
