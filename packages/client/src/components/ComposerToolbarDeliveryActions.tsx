import type { ComponentProps } from "react";
import {
  getTextTooltipAttributes,
  type useTooltipMode,
} from "../hooks/useTooltipAppearance";
import type { useI18n } from "../i18n";
import actionStyles from "./ComposerActions.module.css";
import type { ToolbarActionsControl } from "./composerToolbarActions";
import type { ToolbarControlPlacement } from "./composerToolbarPlacement";
import { ToolbarProjectQueueButtons } from "./ComposerToolbarProjectQueueButtons";
import { DeliveryGlyph } from "./DeliveryGlyph";
import type { useSourceContextMenu } from "./SourceContextMenu";
import { SpeechPrefixActionCue } from "./SpeechPrefixActionCue";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

export function ToolbarSteerNowToggle({
  t,
  className,
  actionsControl,
  canToggleSteerNow,
  toolbarControlMarker,
}: Pick<ToolbarControlPlacement, "toolbarControlMarker"> & {
  t: ToolbarTranslate;
  className: string;
  actionsControl: ToolbarActionsControl;
  canToggleSteerNow: boolean;
}) {
  if (!canToggleSteerNow || !actionsControl.send) {
    return null;
  }
  return (
    <label
      className={className}
      title={t("toolbarSteerNowTooltip")}
      data-steer-now-toggle
      {...toolbarControlMarker("steerNow")}
    >
      <input
        type="checkbox"
        checked={!!actionsControl.send.steerNowEnabled}
        onChange={actionsControl.send.onToggleSteerNow}
        disabled={actionsControl.disabled}
        aria-label={t("toolbarSteerNowLabel")}
      />
      <span>{t("toolbarSteerNowShortLabel")}</span>
    </label>
  );
}

export function ToolbarTopicShiftButton({
  t,
  menu = false,
  actionsControl,
  showTopicShiftButton,
  toolbarControlMarker,
  inlineTierClass,
  menuTierClass,
  isPriorityCollapsible,
}: ToolbarControlPlacement & {
  t: ToolbarTranslate;
  menu?: boolean;
  actionsControl: ToolbarActionsControl;
  showTopicShiftButton: boolean;
}) {
  const topicShift = actionsControl.topicShift;
  if (
    !showTopicShiftButton ||
    !topicShift ||
    (menu && !isPriorityCollapsible("topicShift"))
  ) {
    return null;
  }
  return (
    <button
      type="button"
      {...toolbarControlMarker("topicShift")}
      onClick={topicShift.onTopicShift}
      disabled={actionsControl.disabled || topicShift.canSend === false}
      className={(menu ? menuTierClass : inlineTierClass)(
        "topicShift",
        actionStyles.sendButton,
        actionStyles.patientQueueAction,
      )}
      aria-label={t("toolbarTopicShiftLabel")}
      title={t("toolbarTopicShiftTooltip")}
      role={menu ? "menuitem" : undefined}
    >
      <DeliveryGlyph className={actionStyles.sendIcon}>↷</DeliveryGlyph>
    </button>
  );
}

export function ToolbarStopButton({
  t,
  actionsControl,
  showStopButton,
  stopMenu,
  escapeInterruptDisabled,
  setEscapeInterruptDisabled,
}: {
  t: ToolbarTranslate;
  actionsControl: ToolbarActionsControl;
  showStopButton: boolean;
  stopMenu: ReturnType<typeof useSourceContextMenu>;
  escapeInterruptDisabled: boolean;
  setEscapeInterruptDisabled: (disabled: boolean) => void;
}) {
  return (
    <>
      {showStopButton && actionsControl.stop && (
        <button
          type="button"
          {...stopMenu.targetProps(
            [
              {
                label: t(
                  escapeInterruptDisabled
                    ? "toolbarEnableEscInterrupt"
                    : "toolbarDisableEscInterrupt",
                ),
                onSelect: () =>
                  setEscapeInterruptDisabled(!escapeInterruptDisabled),
              },
            ],
            actionsControl.stop.onStop,
          )}
          className={actionStyles.stopButton}
          aria-label={t("toolbarStop")}
          aria-haspopup="menu"
          title={`${t("toolbarStop")}${escapeInterruptDisabled ? "" : " (Esc)"} — ${t("toolbarStopOptionsHint")}`}
        >
          <span className={actionStyles.stopIcon} />
        </button>
      )}
    </>
  );
}

export function ToolbarDeliveryActions({
  t,
  actionsControl,
  hidePrimaryDeliveryActions,
  showActionsControl,
  showSendButton,
  showTopicShiftButton,
  canToggleSteerNow,
  projectQueueButtons,
  tooltipMode,
  ...placement
}: ToolbarControlPlacement & {
  t: ToolbarTranslate;
  actionsControl: ToolbarActionsControl;
  hidePrimaryDeliveryActions: boolean;
  showActionsControl: boolean;
  showSendButton: boolean;
  showTopicShiftButton: boolean;
  canToggleSteerNow: boolean;
  projectQueueButtons: Omit<
    ComponentProps<typeof ToolbarProjectQueueButtons>,
    "menu" | keyof ToolbarControlPlacement
  >;
  tooltipMode: ReturnType<typeof useTooltipMode>;
}) {
  const { toolbarControlMarker, inlineTierClass } = placement;
  const queueControl = actionsControl.send?.queue;
  return (
    <>
      {showActionsControl && actionsControl.send ? (
        <>
          <ToolbarSteerNowToggle
            t={t}
            className={inlineTierClass("steerNow", actionStyles.steerNowToggle)}
            actionsControl={actionsControl}
            canToggleSteerNow={canToggleSteerNow}
            toolbarControlMarker={toolbarControlMarker}
          />
          {!hidePrimaryDeliveryActions &&
            queueControl?.hasDualActions &&
            actionsControl.send.primaryActionKind !== "queue" &&
            queueControl.onQueue && (
              <button
                type="button"
                onClick={queueControl.onQueue}
                disabled={
                  actionsControl.disabled || !actionsControl.send.canSend
                }
                className={`${actionStyles.sendButton} ${actionStyles.queueButton}`}
                data-send-button
                aria-label={
                  actionsControl.send.speechMessagePrefix
                    ? t("speechPrefixDeliveryLabel", {
                        action: t("toolbarQueueLabel"),
                        prefix: actionsControl.send.speechMessagePrefix,
                      })
                    : t("toolbarQueueLabel")
                }
                title={
                  actionsControl.send.speechMessagePrefix
                    ? t("speechPrefixDeliveryTooltip", {
                        tooltip: queueControl.queueTooltip,
                        prefix: actionsControl.send.speechMessagePrefix,
                      })
                    : queueControl.queueTooltip
                }
              >
                <DeliveryGlyph className={actionStyles.sendIcon}>
                  →
                </DeliveryGlyph>
                {actionsControl.send.speechMessagePrefix && (
                  <SpeechPrefixActionCue
                    prefix={actionsControl.send.speechMessagePrefix}
                  />
                )}
              </button>
            )}
          {!hidePrimaryDeliveryActions &&
            queueControl?.hasDualActions &&
            actionsControl.send.primaryActionKind === "queue" &&
            queueControl.onSteer && (
              <button
                type="button"
                onClick={queueControl.onSteer}
                disabled={
                  actionsControl.disabled || !actionsControl.send.canSend
                }
                className={actionStyles.sendButton}
                data-send-button
                aria-label={
                  actionsControl.send.speechMessagePrefix
                    ? t("speechPrefixDeliveryLabel", {
                        action: t("toolbarSteerTooltip"),
                        prefix: actionsControl.send.speechMessagePrefix,
                      })
                    : t("toolbarSteerTooltip")
                }
                title={
                  actionsControl.send.speechMessagePrefix
                    ? t("speechPrefixDeliveryTooltip", {
                        tooltip: t("toolbarSteerTooltip"),
                        prefix: actionsControl.send.speechMessagePrefix,
                      })
                    : t("toolbarSteerTooltip")
                }
              >
                <DeliveryGlyph className={actionStyles.sendIcon}>
                  ↗
                </DeliveryGlyph>
                {actionsControl.send.speechMessagePrefix && (
                  <SpeechPrefixActionCue
                    prefix={actionsControl.send.speechMessagePrefix}
                  />
                )}
              </button>
            )}
          {!hidePrimaryDeliveryActions && actionsControl.send.alternate && (
            <button
              type="button"
              onClick={actionsControl.send.alternate.onClick}
              disabled={actionsControl.disabled || !actionsControl.send.canSend}
              className={actionStyles.sendButton}
              data-send-button
              aria-label={
                actionsControl.send.speechMessagePrefix
                  ? t("speechPrefixDeliveryLabel", {
                      action: actionsControl.send.alternate.label,
                      prefix: actionsControl.send.speechMessagePrefix,
                    })
                  : actionsControl.send.alternate.label
              }
              title={
                actionsControl.send.speechMessagePrefix
                  ? t("speechPrefixDeliveryTooltip", {
                      tooltip: actionsControl.send.alternate.tooltip,
                      prefix: actionsControl.send.speechMessagePrefix,
                    })
                  : actionsControl.send.alternate.tooltip
              }
            >
              <DeliveryGlyph className={actionStyles.sendIcon}>
                {actionsControl.send.alternate.icon}
              </DeliveryGlyph>
              {actionsControl.send.speechMessagePrefix && (
                <SpeechPrefixActionCue
                  prefix={actionsControl.send.speechMessagePrefix}
                />
              )}
            </button>
          )}
          <ToolbarTopicShiftButton
            t={t}
            actionsControl={actionsControl}
            showTopicShiftButton={showTopicShiftButton}
            {...placement}
          />
          <ToolbarProjectQueueButtons {...projectQueueButtons} {...placement} />
          {showSendButton && (
            <button
              type="button"
              onClick={actionsControl.send?.onSend}
              onContextMenu={
                actionsControl.send.onSendOptions
                  ? (event) => {
                      event.preventDefault();
                      actionsControl.send?.onSendOptions?.();
                    }
                  : undefined
              }
              disabled={actionsControl.disabled || !actionsControl.send.canSend}
              className={`${actionStyles.sendButton} ${actionsControl.send.primaryActionKind === "queue" ? actionStyles.queueMode : ""}`}
              data-send-button-with-help=""
              data-send-button
              data-queue-mode={
                actionsControl.send.primaryActionKind === "queue" || undefined
              }
              aria-label={
                actionsControl.send.primarySpeechMessagePrefix
                  ? t("speechPrefixDeliveryLabel", {
                      action: actionsControl.send.primaryActionLabel,
                      prefix: actionsControl.send.primarySpeechMessagePrefix,
                    })
                  : actionsControl.send.primaryActionLabel
              }
              {...getTextTooltipAttributes(
                actionsControl.send.primarySpeechMessagePrefix
                  ? t("speechPrefixDeliveryTooltip", {
                      tooltip: actionsControl.send.tooltip,
                      prefix: actionsControl.send.primarySpeechMessagePrefix,
                    })
                  : actionsControl.send.tooltip,
                tooltipMode,
              )}
            >
              <DeliveryGlyph className={actionStyles.sendIcon}>
                {actionsControl.send.icon}
              </DeliveryGlyph>
              {actionsControl.send.primarySpeechMessagePrefix && (
                <SpeechPrefixActionCue
                  prefix={actionsControl.send.primarySpeechMessagePrefix}
                />
              )}
            </button>
          )}
        </>
      ) : null}
    </>
  );
}
