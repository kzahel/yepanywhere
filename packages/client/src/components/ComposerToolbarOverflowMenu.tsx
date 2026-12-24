import type { ComponentProps, Dispatch, SetStateAction } from "react";
import { AsyncQuestionsButton } from "./AsyncQuestionsButton";
import { AttachmentButton } from "./AttachmentButton";
import attachStyles from "./AttachmentButton.module.css";
import actionStyles from "./ComposerActions.module.css";
import type { ToolbarActionsControl } from "./composerToolbarActions";
import { LazyBrowserDebugToolbarButton } from "./ComposerToolbarBrowserDebug";
import { ToolbarBtwButton } from "./ComposerToolbarBtwButton";
import {
  ToolbarSteerNowToggle,
  ToolbarTopicShiftButton,
} from "./ComposerToolbarDeliveryActions";
import type { ToolbarControlPlacement } from "./composerToolbarPlacement";
import { ToolbarProjectQueueButtons } from "./ComposerToolbarProjectQueueButtons";
import { ToolbarContextUsage } from "./ComposerToolbarContextUsage";
import {
  ToolbarDoneIcon,
  type ToolbarSessionOptionControls,
} from "./ComposerToolbarSessionOptions";
import type { ToolbarShortcutsControl } from "./ComposerToolbarShortcutsHelp";
import { ToolbarStatusAges } from "./ComposerToolbarStatusAges";
import { ToolbarTranscriptSearchButton } from "./ComposerToolbarTranscriptSearch";
import { ConversationViewIcon } from "./ConversationViewIcon";
import toolbarModuleStyles from "./MessageInputToolbar.module.css";
import { ModeSelector } from "./ModeSelector";
import { SlashCommandButton } from "./SlashCommandButton";
import { ThinkingToolbarControl } from "./ThinkingToolbarControl";
import { RenderModeGlyph } from "./ui/RenderModeGlyph";

export function ToolbarOverflowMenu({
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
  statusAges,
  shortcutsControl,
  openShortcutSettings,
  startShortcutsLongPress,
  clearShortcutsLongPress,
  actionsControl,
  canToggleSteerNow,
  showTopicShiftButton,
  projectQueueButtons,
  bottomOverflowOpen,
  setBottomOverflowOpen,
  ...placement
}: ToolbarSessionOptionControls &
  ToolbarControlPlacement & {
    statusAges: Omit<
      ComponentProps<typeof ToolbarStatusAges>,
      "className" | "containerRef"
    >;
    shortcutsControl: ToolbarShortcutsControl;
    openShortcutSettings: () => void;
    startShortcutsLongPress: () => void;
    clearShortcutsLongPress: () => void;
    actionsControl: ToolbarActionsControl;
    canToggleSteerNow: boolean;
    showTopicShiftButton: boolean;
    projectQueueButtons: Omit<
      ComponentProps<typeof ToolbarProjectQueueButtons>,
      "menu" | keyof ToolbarControlPlacement
    >;
    bottomOverflowOpen: boolean;
    setBottomOverflowOpen: Dispatch<SetStateAction<boolean>>;
  }) {
  const { toolbarControlMarker, menuTierClass, isPriorityCollapsible } =
    placement;
  const shortcutsPopoverOpen = shortcutsControl.open;
  return (
    <div
      className={`${toolbarModuleStyles.overflow} ${toolbarModuleStyles.composerBottomOverflow} `}
      data-composer-bottom-overflow
    >
      <button
        type="button"
        className={toolbarModuleStyles.composerBottomOverflowButton}
        aria-label={t("toolbarOverflowMenu")}
        aria-expanded={bottomOverflowOpen}
        onClick={() => setBottomOverflowOpen((open) => !open)}
      >
        ...
      </button>
      {bottomOverflowOpen && (
        <div
          className={toolbarModuleStyles.composerBottomOverflowMenu}
          data-composer-bottom-overflow-menu
          role="menu"
        >
          <div
            className={`${toolbarModuleStyles.composerBottomOverflowMenuGroup} ${toolbarModuleStyles.composerBottomOverflowMenuLeft}`}
            data-composer-bottom-overflow-menu-group
          >
            {visibility.modeSelector &&
              modeControl &&
              isPriorityCollapsible("modeSelector") && (
                <span
                  className={menuTierClass("modeSelector")}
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
            {visibility.attachments && isPriorityCollapsible("attachments") && (
              <AttachmentButton
                className={menuTierClass(
                  "attachments",
                  attachStyles.attachButton,
                )}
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
            {visibility.sessionStatus &&
              isPriorityCollapsible("sessionStatus") && (
                <ToolbarStatusAges
                  {...statusAges}
                  className={menuTierClass(
                    "sessionStatus",
                    toolbarModuleStyles.composerStatusAges,
                  )}
                />
              )}
          </div>
          <div
            className={`${toolbarModuleStyles.composerBottomOverflowMenuGroup} ${toolbarModuleStyles.composerBottomOverflowMenuRight}`}
            data-composer-bottom-overflow-menu-group
          >
            {visibility.slashMenu &&
              slashControl &&
              isPriorityCollapsible("slashMenu") && (
                <span
                  className={menuTierClass("slashMenu")}
                  {...toolbarControlMarker("slashMenu")}
                >
                  <SlashCommandButton
                    commands={slashControl.commands}
                    onSelectCommand={slashControl.onSelectCommand}
                    disabled={slashControl.disabled}
                  />
                </span>
              )}
            {visibility.thinkingToggle &&
              thinkingControl &&
              isPriorityCollapsible("thinkingToggle") && (
                <span
                  className={menuTierClass("thinkingToggle")}
                  {...toolbarControlMarker("thinkingToggle", true)}
                >
                  <ThinkingToolbarControl control={thinkingControl} t={t} />
                </span>
              )}
            {visibility.renderMode &&
              renderModeControl &&
              isPriorityCollapsible("renderMode") && (
                <button
                  type="button"
                  {...toolbarControlMarker("renderMode")}
                  className={menuTierClass(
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
                  role="menuitemcheckbox"
                  aria-checked={
                    renderModeControl.state === "mixed"
                      ? "mixed"
                      : renderModeControl.state === "rendered"
                  }
                >
                  <RenderModeGlyph />
                </button>
              )}
            {visibility.conversationView &&
              conversationViewControl &&
              isPriorityCollapsible("conversationView") && (
                <button
                  type="button"
                  {...toolbarControlMarker("conversationView")}
                  data-conversation-view-toolbar-button
                  className={menuTierClass(
                    "conversationView",
                    toolbarModuleStyles.conversationViewToolbarButton,
                    conversationViewControl.enabled
                      ? toolbarModuleStyles.active
                      : "",
                  )}
                  onClick={conversationViewControl.onToggle}
                  title={conversationViewControl.title}
                  aria-label={conversationViewControl.title}
                  role="menuitemcheckbox"
                  aria-checked={conversationViewControl.enabled}
                >
                  <ConversationViewIcon />
                </button>
              )}
            {visibility.browserDebug &&
              browserDebugControl &&
              isPriorityCollapsible("browserDebug") && (
                <LazyBrowserDebugToolbarButton
                  t={t}
                  control={browserDebugControl}
                  menuItem
                  dataAttributes={toolbarControlMarker("browserDebug", true)}
                  className={[
                    menuTierClass("browserDebug"),
                    toolbarModuleStyles.browserDebugButton,
                    browserDebugControl.active
                      ? toolbarModuleStyles.browserDebugButtonActive
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                />
              )}

            {visibility.syntheticDone &&
              doneControl &&
              isPriorityCollapsible("syntheticDone") && (
                <button
                  type="button"
                  {...toolbarControlMarker("syntheticDone")}
                  className={`${menuTierClass("syntheticDone")} ${toolbarModuleStyles.doneButton}`}
                  onClick={doneControl.onDone}
                  title={doneControl.title}
                  aria-label={doneControl.title}
                  role="menuitem"
                  data-testid="synthetic-done-overflow-button"
                >
                  <ToolbarDoneIcon />
                </button>
              )}
            {isPriorityCollapsible("transcriptSearch") && (
              <ToolbarTranscriptSearchButton
                t={t}
                className={`${menuTierClass("transcriptSearch")} ${toolbarModuleStyles.transcriptSearchButton}`}
                menu
                visibility={visibility}
                shortcutsControl={shortcutsControl}
                setBottomOverflowOpen={setBottomOverflowOpen}
                toolbarControlMarker={toolbarControlMarker}
              />
            )}
            {visibility.shortcutsHelp &&
              isPriorityCollapsible("shortcutsHelp") && (
                <button
                  type="button"
                  {...toolbarControlMarker("shortcutsHelp", true)}
                  className={menuTierClass(
                    "shortcutsHelp",
                    toolbarModuleStyles.sessionShortcutsHelpButton,
                  )}
                  aria-label={t("toolbarKeyboardShortcutsAria")}
                  aria-expanded={shortcutsPopoverOpen}
                  onClick={() => shortcutsControl.setOpen((open) => !open)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    openShortcutSettings();
                  }}
                  onTouchStart={startShortcutsLongPress}
                  onTouchEnd={clearShortcutsLongPress}
                  onTouchCancel={clearShortcutsLongPress}
                  onTouchMove={clearShortcutsLongPress}
                  role="menuitem"
                >
                  ?
                </button>
              )}
            {isPriorityCollapsible("contextUsage") && (
              <ToolbarContextUsage
                className={menuTierClass(
                  "contextUsage",
                  toolbarModuleStyles.contextToolbarControl,
                )}
                visibility={visibility}
                actionsControl={actionsControl}
                toolbarControlMarker={toolbarControlMarker}
              />
            )}
            {isPriorityCollapsible("btw") && (
              <ToolbarBtwButton
                className={menuTierClass(
                  "btw",
                  toolbarModuleStyles.btwToolbarButton,
                  actionsControl.btw?.pressed ? toolbarModuleStyles.active : "",
                  actionsControl.btw?.mode === "focus-existing"
                    ? toolbarModuleStyles.hasAsides
                    : "",
                )}
                menu
                visibility={visibility}
                actionsControl={actionsControl}
                toolbarControlMarker={toolbarControlMarker}
              />
            )}
            {isPriorityCollapsible("steerNow") && (
              <ToolbarSteerNowToggle
                t={t}
                className={menuTierClass(
                  "steerNow",
                  actionStyles.steerNowToggle,
                )}
                actionsControl={actionsControl}
                canToggleSteerNow={canToggleSteerNow}
                toolbarControlMarker={toolbarControlMarker}
              />
            )}
            <ToolbarTopicShiftButton
              t={t}
              menu
              actionsControl={actionsControl}
              showTopicShiftButton={showTopicShiftButton}
              {...placement}
            />
            <ToolbarProjectQueueButtons
              {...projectQueueButtons}
              menu
              {...placement}
            />
          </div>
          <AsyncQuestionsButton overflow />
        </div>
      )}
    </div>
  );
}
