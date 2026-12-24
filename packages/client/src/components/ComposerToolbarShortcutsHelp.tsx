import type { Dispatch, SetStateAction } from "react";
import type { useI18n } from "../i18n";
import type { SessionIsearchScope } from "../lib/sessionIsearchGuide";
import {
  getIsearchAlternateRows,
  getIsearchPreviousKeys,
} from "./composerSearchShortcuts";
import type { ToolbarControlPlacement } from "./composerToolbarPlacement";
import toolbarModuleStyles from "./MessageInputToolbar.module.css";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

export interface ToolbarShortcutsControl {
  open: boolean;
  isearchScope: SessionIsearchScope | null;
  setOpen: Dispatch<SetStateAction<boolean>>;
  settingsOpen: boolean;
  setSettingsOpen: Dispatch<SetStateAction<boolean>>;
  hasDualActions: boolean;
  enterActionKind: "send" | "steer" | "queue";
  canSwapEnterAction: boolean;
  onSwapEnterAction?: () => void;
  queueShortcutLabel: string;
  canForkAfterSummary?: boolean;
}

function ToolbarShortcutsPopover({
  t,
  shortcutsControl,
  escapeInterruptDisabled,
}: {
  t: ToolbarTranslate;
  shortcutsControl: ToolbarShortcutsControl;
  escapeInterruptDisabled: boolean;
}) {
  const shortcutSettings =
    shortcutsControl.canSwapEnterAction && shortcutsControl.onSwapEnterAction
      ? { onSwapEnterAction: shortcutsControl.onSwapEnterAction }
      : null;
  return (
    <div
      className={`${toolbarModuleStyles.sessionShortcutsPopover} ${shortcutsControl.isearchScope !== null ? toolbarModuleStyles["is-isearch-guide"] : ""}`}
      role="dialog"
      aria-label={t("toolbarKeyboardShortcutsAria")}
    >
      {shortcutsControl.isearchScope !== null ? (
        <>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              {getIsearchPreviousKeys(shortcutsControl.isearchScope).map(
                (key) => (
                  <kbd key={key}>{key}</kbd>
                ),
              )}
              {shortcutsControl.isearchScope === "user" && (
                <>
                  <span>{t("commonOr")}</span>
                  <kbd>Ctrl</kbd>
                  <kbd>Alt</kbd>
                  <kbd>R</kbd>
                </>
              )}
            </span>
            <span>{t("toolbarShortcutPreviousMatch")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Enter</kbd>
            </span>
            <span>{t("toolbarShortcutJump")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>↑</kbd>
              <kbd>↓</kbd>
            </span>
            <span>{t("toolbarShortcutPreviousNextMatch")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              {t("toolbarShortcutClick")}
            </span>
            <span>{t("toolbarShortcutPreviewRailJumps")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Esc</kbd>
            </span>
            <span>{t("toolbarShortcutCancelRestoreFocus")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>End</kbd>
            </span>
            <span>{t("toolbarShortcutScrollToCurrent")}</span>
          </div>
          {getIsearchAlternateRows(shortcutsControl.isearchScope, t).map(
            (row) => (
              <div
                key={row.label}
                className={toolbarModuleStyles.sessionShortcutsRow}
                data-session-shortcuts-row
              >
                <span className={toolbarModuleStyles.sessionShortcutsKeys}>
                  {row.keys.map((key) => (
                    <kbd key={key}>{key}</kbd>
                  ))}
                  {row.scope === "user" && (
                    <>
                      <span>{t("commonOr")}</span>
                      <kbd>Ctrl</kbd>
                      <kbd>Alt</kbd>
                      <kbd>R</kbd>
                    </>
                  )}
                </span>
                <span>{row.label}</span>
              </div>
            ),
          )}
        </>
      ) : (
        <>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>R</kbd>
              <span>{t("commonOr")}</span>
              <kbd>Ctrl</kbd>
              <kbd>Alt</kbd>
              <kbd>R</kbd>
            </span>
            <span>{t("toolbarShortcutUserTurnReverseSearch")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>S</kbd>
            </span>
            <span>{t("toolbarShortcutAllTurnReverseSearch")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>Alt</kbd>
              <kbd>S</kbd>
            </span>
            <span>{t("toolbarShortcutFullSessionReverseSearch")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>Alt</kbd>
              <kbd>K</kbd>
            </span>
            <span>{t("toolbarShortcutLinkReverseSearch")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Enter</kbd>
            </span>
            <span>
              {shortcutsControl.hasDualActions
                ? t("toolbarShortcutSteerCurrentTurn")
                : t("toolbarShortcutSend")}
            </span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Shift</kbd>
              <kbd>Enter</kbd>
            </span>
            <span>{t("toolbarShortcutNewLine")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>Enter</kbd>
            </span>
            <span>{shortcutsControl.queueShortcutLabel}</span>
          </div>
          {shortcutsControl.canForkAfterSummary && (
            <div
              className={toolbarModuleStyles.sessionShortcutsRow}
              data-session-shortcuts-row
            >
              <span className={toolbarModuleStyles.sessionShortcutsKeys}>
                <kbd>Ctrl</kbd>
                <kbd>Alt</kbd>
                <kbd>Enter</kbd>
              </span>
              <span>{t("toolbarShortcutForkAfterSummary")}</span>
            </div>
          )}
          {shortcutSettings && (
            <div
              className={`${toolbarModuleStyles.sessionShortcutsRow} ${toolbarModuleStyles.sessionShortcutsRowMuted}`}
              data-session-shortcuts-row
            >
              <span className={toolbarModuleStyles.sessionShortcutsKeys}>
                {t("toolbarShortcutRightClickLongPress")}
              </span>
              <span>{t("toolbarShortcutChangeKeys")}</span>
            </div>
          )}
          {shortcutsControl.settingsOpen && shortcutSettings && (
            <div className={toolbarModuleStyles.sessionShortcutsSettings}>
              <div
                className={toolbarModuleStyles.sessionShortcutsRow}
                data-session-shortcuts-row
              >
                <span className={toolbarModuleStyles.sessionShortcutsKeys}>
                  <kbd>Enter</kbd>
                </span>
                <span>
                  {shortcutsControl.enterActionKind === "queue"
                    ? t("toolbarShortcutQueueCurrentTurn")
                    : t("toolbarShortcutSteerCurrentTurn")}
                </span>
              </div>
              <button
                type="button"
                className={toolbarModuleStyles.sessionShortcutsAction}
                onClick={shortcutSettings.onSwapEnterAction}
              >
                {t("toolbarShortcutSwapEnterCtrlEnter")}
              </button>
            </div>
          )}
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>B</kbd>
            </span>
            <span>{t("toolbarShortcutStartBtwAside")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Esc</kbd>
            </span>
            <span>
              {t(
                escapeInterruptDisabled
                  ? "toolbarShortcutCancelOverlay"
                  : "toolbarShortcutStopAgentCancelOverlay",
              )}
            </span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>P</kbd>
            </span>
            <span>{t("toolbarShortcutRecallLastSentText")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>K</kbd>
            </span>
            <span>{t("toolbarShortcutCancelLatestQueuedMessage")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>O</kbd>
            </span>
            <span>{t("toolbarShortcutToggleThinkingTranscript")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>End</kbd>
            </span>
            <span>{t("toolbarShortcutScrollToCurrent")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>G</kbd>
            </span>
            <span>{t("toolbarShortcutClearComposer")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>U</kbd>
            </span>
            <span>{t("toolbarShortcutFullPaneComposer")}</span>
          </div>
          <div
            className={toolbarModuleStyles.sessionShortcutsRow}
            data-session-shortcuts-row
          >
            <span className={toolbarModuleStyles.sessionShortcutsKeys}>
              <kbd>Ctrl</kbd>
              <kbd>Shift</kbd>
              <kbd>M</kbd>
            </span>
            <span>{t("toolbarShortcutRenderedSourceMode")}</span>
          </div>
        </>
      )}
    </div>
  );
}

export function ToolbarShortcutsHelp({
  t,
  shortcutsControl,
  escapeInterruptDisabled,
  openShortcutSettings,
  startShortcutsLongPress,
  clearShortcutsLongPress,
  toolbarControlMarker,
  inlineTierClass,
}: Pick<ToolbarControlPlacement, "toolbarControlMarker" | "inlineTierClass"> & {
  t: ToolbarTranslate;
  shortcutsControl: ToolbarShortcutsControl;
  escapeInterruptDisabled: boolean;
  openShortcutSettings: () => void;
  startShortcutsLongPress: () => void;
  clearShortcutsLongPress: () => void;
}) {
  const shortcutsPopoverOpen = shortcutsControl.open;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: pointer leave only hides the adjacent shortcuts popover
    <div
      className={inlineTierClass(
        "shortcutsHelp",
        toolbarModuleStyles.sessionShortcutsHelp,
      )}
      onMouseLeave={() => {
        shortcutsControl.setOpen(false);
        shortcutsControl.setSettingsOpen(false);
      }}
    >
      <button
        type="button"
        className={toolbarModuleStyles.sessionShortcutsHelpButton}
        {...toolbarControlMarker("shortcutsHelp", true)}
        aria-label={t("toolbarKeyboardShortcutsAria")}
        aria-expanded={shortcutsPopoverOpen}
        onClick={() => shortcutsControl.setOpen((open) => !open)}
        onContextMenu={(event) => {
          event.preventDefault();
          openShortcutSettings();
        }}
        onFocus={() => shortcutsControl.setOpen(true)}
        onBlur={(event) => {
          if (
            !event.currentTarget.parentElement?.contains(
              event.relatedTarget as Node | null,
            )
          ) {
            shortcutsControl.setOpen(false);
          }
        }}
        onMouseEnter={() => shortcutsControl.setOpen(true)}
        onTouchStart={startShortcutsLongPress}
        onTouchEnd={clearShortcutsLongPress}
        onTouchCancel={clearShortcutsLongPress}
        onTouchMove={clearShortcutsLongPress}
      >
        ?
      </button>
      {shortcutsPopoverOpen && (
        <ToolbarShortcutsPopover
          t={t}
          shortcutsControl={shortcutsControl}
          escapeInterruptDisabled={escapeInterruptDisabled}
        />
      )}
    </div>
  );
}
