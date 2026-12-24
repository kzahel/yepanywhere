import type { RefObject } from "react";
import type { useI18n } from "../i18n";
import { formatAbsoluteTimestamp } from "../lib/messageAge";
import type { ProviderRuntimeDisplay } from "../lib/providerRuntimeStatus";
import { messageInputToolbarStateClasses } from "./composerStateClasses";
import type { ToolbarControlPlacement } from "./composerToolbarPlacement";
import {
  formatLivenessAge,
  type LivenessDisplay,
} from "./composerToolbarStatus";
import { MessageAge } from "./MessageAge";
import toolbarModuleStyles from "./MessageInputToolbar.module.css";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

export interface ToolbarStatusControl {
  showToolbarStatus: boolean;
  showLivenessChip: boolean;
  livenessDisplay: LivenessDisplay | null;
  livenessSummary: string | null;
  providerRuntimeDisplay?: ProviderRuntimeDisplay | null;
  nowMs: number;
  showLastActivityChip: boolean;
  showLastActivityPrefix: boolean;
  lastActivityMs: number | null;
  lastActivityIsPast: boolean;
  positionTimestampMs: number | null;
  showPositionTimestamp: boolean;
  /** Position age present regardless of the sessionStatus toggle (compact float). */
  hasPositionAge: boolean;
  /** Last-activity freshness present regardless of the sessionStatus toggle. */
  hasLastActivityAge: boolean;
}

export function ToolbarStatusAges({
  t,
  className,
  containerRef,
  toolbarControlMarker,
  statusControl,
  livenessDisplay,
  providerRuntimeDisplay,
  showToolbarStatus,
  showLivenessChip,
  showProviderRuntimeChip,
  showPositionChip,
  showLastActivityChip,
}: Pick<ToolbarControlPlacement, "toolbarControlMarker"> & {
  t: ToolbarTranslate;
  className: string | undefined;
  containerRef?: RefObject<HTMLDivElement | null>;
  statusControl?: ToolbarStatusControl | null;
  livenessDisplay: LivenessDisplay | null;
  providerRuntimeDisplay: ProviderRuntimeDisplay | null;
  showToolbarStatus: boolean;
  showLivenessChip: boolean;
  showProviderRuntimeChip: boolean;
  showPositionChip: boolean;
  showLastActivityChip: boolean;
}) {
  if (!showToolbarStatus || !statusControl) {
    return null;
  }

  return (
    <div
      ref={containerRef}
      className={className}
      data-composer-status-ages
      {...toolbarControlMarker("sessionStatus")}
    >
      {showLivenessChip && livenessDisplay && (
        <div
          className={`${toolbarModuleStyles.composerStatusChip} ${toolbarModuleStyles.composerLivenessStatus} ${messageInputToolbarStateClasses[`is-${livenessDisplay.tone}`] ?? ""}`}
          data-composer-liveness-status
          role="status"
          aria-label={t("toolbarLivenessAria", {
            summary: statusControl.livenessSummary ?? "",
          })}
          title={livenessDisplay.title}
        >
          {livenessDisplay.timestampMs !== null ? (
            <time
              className={toolbarModuleStyles.composerLivenessTime}
              dateTime={new Date(livenessDisplay.timestampMs).toISOString()}
              title={`${formatAbsoluteTimestamp(livenessDisplay.timestampMs)}\n${livenessDisplay.title}`}
            >
              {formatLivenessAge(
                t,
                livenessDisplay.timestampMs,
                statusControl.nowMs,
              )}
            </time>
          ) : (
            <span className={toolbarModuleStyles.composerLivenessTime}>
              {livenessDisplay.prefix}
            </span>
          )}
        </div>
      )}
      {showProviderRuntimeChip && providerRuntimeDisplay && (
        <div
          className={`${toolbarModuleStyles.composerStatusChip} ${toolbarModuleStyles.composerProviderRuntimeStatus} ${messageInputToolbarStateClasses[`is-${providerRuntimeDisplay.tone}`] ?? ""}`}
          data-composer-provider-runtime-status
          role="status"
          aria-label={t("toolbarProviderRuntimeAria", {
            summary: providerRuntimeDisplay.summary,
          })}
          title={providerRuntimeDisplay.title}
        >
          {providerRuntimeDisplay.retryAtMs !== null ? (
            <time
              dateTime={new Date(
                providerRuntimeDisplay.retryAtMs,
              ).toISOString()}
            >
              {providerRuntimeDisplay.summary}
            </time>
          ) : (
            <span>{providerRuntimeDisplay.summary}</span>
          )}
        </div>
      )}
      {showPositionChip && (
        <div
          className={`${toolbarModuleStyles.composerStatusChip} ${toolbarModuleStyles.composerActivityAgeCompact}`}
          role="status"
          aria-label={t("toolbarPositionAgeAria")}
        >
          <MessageAge
            timestampMs={statusControl.positionTimestampMs}
            nowMs={statusControl.nowMs}
            className={toolbarModuleStyles.composerPositionAgeTime}
            formatLabel={(label) => {
              const localizedLabel =
                label === "now"
                  ? t("toolbarRelativeAgeNow")
                  : t("toolbarRelativeAgePast", { age: label });
              return t("toolbarPositionAge", { age: localizedLabel });
            }}
          />
        </div>
      )}
      {showLastActivityChip && (
        <div
          className={`${toolbarModuleStyles.composerStatusChip} ${statusControl.showLastActivityPrefix ? "" : ` ${toolbarModuleStyles.composerActivityAgeCompact}`}`}
          role="status"
          aria-label={t("toolbarLastActivityAria")}
        >
          <MessageAge
            timestampMs={statusControl.lastActivityMs}
            nowMs={statusControl.nowMs}
            className={toolbarModuleStyles.composerActivityAgeTime}
            formatLabel={(label) => {
              const localizedLabel =
                label === "now" ? t("toolbarRelativeAgeNow") : label;
              if (statusControl.showLastActivityPrefix) {
                return t("toolbarLastActivityAge", {
                  age: localizedLabel,
                });
              }
              return statusControl.lastActivityIsPast
                ? t("toolbarRelativeAgePast", { age: localizedLabel })
                : localizedLabel;
            }}
          />
        </div>
      )}
    </div>
  );
}
