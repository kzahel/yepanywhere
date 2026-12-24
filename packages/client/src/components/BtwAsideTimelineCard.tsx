import { useI18n } from "../i18n";
import { BtwAsideTranscript } from "./BtwAsidePane";
import btwStyles from "./BtwAsideTranscript.module.css";
import { btwAsideStatusClasses } from "./btwAsideStatusClasses";
import type { BtwAsideTimelineItem } from "./chunkedTimelinePrepend";
import styles from "./MessageList.module.css";
import { Banner } from "./ui/Banner";
import { Button, ButtonBase } from "./ui/Button";

export function BtwAsideTimelineCard({
  aside,
  onFocus,
  onDone,
  onStop,
  onToggleExpanded,
  onTransferTurn,
}: {
  aside: BtwAsideTimelineItem;
  onFocus?: (asideId: string) => void;
  onDone?: () => void;
  onStop?: (asideId: string) => void;
  onToggleExpanded?: (asideId: string) => void;
  onTransferTurn?: (text: string) => void;
}) {
  const { t } = useI18n();
  const canExpand = Boolean(
    aside.request ||
      aside.followUps.length > 0 ||
      aside.responses.length > 0 ||
      (aside.turns?.length ?? 0) > 0,
  );

  return (
    <div
      className={`${btwStyles.btwAsideCard} ${btwStyles.btwAsideCardHistory} ${btwAsideStatusClasses[aside.status] ?? ""} ${aside.isFocused ? `${btwStyles["is-focused"]}` : ""}`}
      data-btw-aside-card
      data-is-failed={aside.status === "failed" || undefined}
      data-is-stopped={aside.status === "stopped" || undefined}
      data-btw-aside-card-history
      data-is-focused={aside.isFocused || undefined}
      data-render-id={`btw-${aside.id}`}
    >
      <ButtonBase
        className={btwStyles.btwAsideMain}
        data-btw-aside-main
        onClick={() => onFocus?.(aside.id)}
      >
        <span className={btwStyles.btwAsideMeta} data-btw-aside-meta>
          /btw {aside.status}
        </span>
        <span className={btwStyles.btwAsideRequest} data-btw-aside-request>
          {aside.request || "New aside"}
        </span>
        {aside.followUps.length > 0 && (
          <span
            className={btwStyles.btwAsideFollowups}
            data-btw-aside-followups
          >
            +{aside.followUps.length} follow-up
            {aside.followUps.length === 1 ? "" : "s"}
          </span>
        )}
        {aside.preview && (
          <span className={btwStyles.btwAsidePreview} data-btw-aside-preview>
            {aside.preview}
          </span>
        )}
      </ButtonBase>
      {aside.error && (
        <Banner tone="error" compact className={styles.btwAsideError}>
          {aside.error}
        </Banner>
      )}
      {aside.expanded && canExpand && (
        <BtwAsideTranscript
          aside={aside}
          autoScrollLatest
          onTransferToComposer={onTransferTurn}
        />
      )}
      <div className={btwStyles.btwAsideActions} data-btw-aside-actions>
        {canExpand && (
          <Button
            size="small"
            className={btwStyles.btwAsideAction}
            data-btw-aside-action
            onClick={() => onToggleExpanded?.(aside.id)}
          >
            {aside.expanded ? "Less" : "Show"}
          </Button>
        )}
        {aside.isFocused ? (
          <Button
            size="small"
            className={btwStyles.btwAsideAction}
            data-btw-aside-action
            onClick={onDone}
            title={t("btwAsideReturnComposerTitle")}
          >
            Done
          </Button>
        ) : (
          <Button
            size="small"
            className={btwStyles.btwAsideAction}
            data-btw-aside-action
            onClick={() => onFocus?.(aside.id)}
          >
            Focus
          </Button>
        )}
        {aside.canStop && (
          <Button
            size="small"
            className={btwStyles.btwAsideAction}
            data-btw-aside-action
            onClick={() => onStop?.(aside.id)}
            title={
              aside.isFocused
                ? "Stop this /btw aside and return to the main session"
                : "Stop this /btw aside"
            }
          >
            Stop
          </Button>
        )}
      </div>
    </div>
  );
}
