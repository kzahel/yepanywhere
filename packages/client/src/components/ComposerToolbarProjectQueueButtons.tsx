import type { RefObject } from "react";
import type { useI18n } from "../i18n";
import actionStyles from "./ComposerActions.module.css";
import type { ToolbarActionsControl } from "./composerToolbarActions";
import type { ToolbarControlPlacement } from "./composerToolbarPlacement";
import { DeliveryGlyph } from "./DeliveryGlyph";
import { NewSessionQueueMark } from "./NewSessionQueueMark";
import { SpeechPrefixActionCue } from "./SpeechPrefixActionCue";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

/** The inline button and its overflow copy share one long press. */
export interface ToolbarNewSessionQueueLongPress {
  suppressNewSessionQueueClickRef: RefObject<boolean>;
  clearNewSessionOptionsLongPress: () => void;
  startNewSessionOptionsLongPress: (open: () => void) => void;
}

export function ToolbarProjectQueueButtons({
  t,
  menu = false,
  actionsControl,
  showProjectQueueButton,
  showCurrentSessionProjectQueueButton,
  showNewSessionProjectQueueButton,
  suppressNewSessionQueueClickRef,
  clearNewSessionOptionsLongPress,
  startNewSessionOptionsLongPress,
  toolbarControlMarker,
  inlineTierClass,
  menuTierClass,
  isPriorityCollapsible,
}: ToolbarControlPlacement &
  ToolbarNewSessionQueueLongPress & {
    t: ToolbarTranslate;
    menu?: boolean;
    actionsControl: ToolbarActionsControl;
    showProjectQueueButton: boolean;
    showCurrentSessionProjectQueueButton: boolean;
    showNewSessionProjectQueueButton: boolean;
  }) {
  if (
    !showProjectQueueButton ||
    !actionsControl.projectQueue ||
    !actionsControl.send
  ) {
    return null;
  }
  const projectQueue = actionsControl.projectQueue;
  const disabled = actionsControl.disabled || !projectQueue.canSend;
  const openNewSessionOptions = projectQueue.onProjectQueueNewSessionOptions;
  const speechPrefix = actionsControl.send.speechMessagePrefix;
  const deliveryLabel = (label: string) =>
    speechPrefix
      ? t("speechPrefixDeliveryLabel", {
          action: label,
          prefix: speechPrefix,
        })
      : label;
  const deliveryTooltip = (tooltip: string | undefined) =>
    speechPrefix && tooltip
      ? t("speechPrefixDeliveryTooltip", {
          tooltip,
          prefix: speechPrefix,
        })
      : tooltip;
  const classNameFor = (
    key: "projectQueue" | "projectQueueNewSessionShortcut",
    ...extra: (string | undefined)[]
  ) =>
    (menu ? menuTierClass : inlineTierClass)(
      key,
      actionStyles.sendButton,
      actionStyles.projectQueueButton,
      ...extra,
    );
  return (
    <>
      {showCurrentSessionProjectQueueButton &&
        (!menu || isPriorityCollapsible("projectQueue")) && (
          <button
            type="button"
            {...toolbarControlMarker("projectQueue")}
            onClick={projectQueue.onProjectQueue}
            disabled={disabled}
            className={classNameFor("projectQueue")}
            data-project-queue-button
            aria-label={deliveryLabel(t("toolbarProjectQueueLabel"))}
            title={deliveryTooltip(projectQueue.tooltip)}
            role={menu ? "menuitem" : undefined}
          >
            <DeliveryGlyph className={actionStyles.sendIcon}>⇥</DeliveryGlyph>
            {speechPrefix && <SpeechPrefixActionCue prefix={speechPrefix} />}
          </button>
        )}
      {showNewSessionProjectQueueButton &&
        (!menu || isPriorityCollapsible("projectQueueNewSessionShortcut")) && (
          <button
            type="button"
            {...toolbarControlMarker(
              "projectQueueNewSessionShortcut",
              !!openNewSessionOptions,
            )}
            onClick={() => {
              if (suppressNewSessionQueueClickRef.current) {
                suppressNewSessionQueueClickRef.current = false;
                return;
              }
              projectQueue.onProjectQueueNewSession?.();
            }}
            onContextMenu={
              openNewSessionOptions
                ? (event) => {
                    event.preventDefault();
                    clearNewSessionOptionsLongPress();
                    openNewSessionOptions();
                  }
                : undefined
            }
            onTouchStart={
              openNewSessionOptions
                ? () => startNewSessionOptionsLongPress(openNewSessionOptions)
                : undefined
            }
            onTouchEnd={clearNewSessionOptionsLongPress}
            onTouchCancel={clearNewSessionOptionsLongPress}
            onTouchMove={clearNewSessionOptionsLongPress}
            aria-haspopup={openNewSessionOptions ? "dialog" : undefined}
            disabled={disabled}
            className={classNameFor(
              "projectQueueNewSessionShortcut",
              actionStyles.projectQueueNewSessionButton,
            )}
            data-project-queue-new-session-button
            aria-label={deliveryLabel(t("toolbarProjectQueueNewSessionLabel"))}
            title={deliveryTooltip(projectQueue.newSessionTooltip)}
            role={menu ? "menuitem" : undefined}
          >
            <DeliveryGlyph className={actionStyles.sendIcon}>⇥</DeliveryGlyph>
            <NewSessionQueueMark />
            {speechPrefix && <SpeechPrefixActionCue prefix={speechPrefix} />}
          </button>
        )}
    </>
  );
}
