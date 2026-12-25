import type { RefObject } from "react";
import { useI18n } from "../i18n";
import styles from "./MessageList.module.css";
import { Button } from "./ui/Button";

/**
 * The boundary above the oldest mounted turn: what is hidden, and the button
 * that reveals or fetches more. Its element is what automatic loading observes.
 */
export function LoadOlderMessages({
  loadOlderBoundaryRef,
  clientTailActive,
  conversationViewTurnLimit,
  conversationWindow,
  effectiveConversationViewEnabled,
  handleLoadOlder,
  hasOlderMessages,
  loadingOlder,
  olderLoadContinuationRequired,
}: {
  loadOlderBoundaryRef: RefObject<HTMLDivElement | null>;
  clientTailActive: boolean;
  conversationViewTurnLimit: number;
  conversationWindow: { hiddenTurnCount: number; visibleTurnCount: number };
  effectiveConversationViewEnabled: boolean;
  handleLoadOlder: () => void;
  hasOlderMessages: boolean;
  loadingOlder: boolean;
  olderLoadContinuationRequired: boolean;
}) {
  const { t } = useI18n();
  return (
    <div
      className={styles.loadOlderMessages}
      data-load-older-messages
      ref={loadOlderBoundaryRef}
    >
      {effectiveConversationViewEnabled &&
      conversationWindow.hiddenTurnCount > 0 ? (
        <span className={styles.loadOlderStatus} data-load-older-status>
          {t("sessionConversationLatestTurns", {
            count: conversationWindow.visibleTurnCount,
          })}
        </span>
      ) : clientTailActive ? (
        <span className={styles.loadOlderStatus} data-load-older-status>
          {t("sessionRecentTranscriptLoaded")}
        </span>
      ) : null}
      {olderLoadContinuationRequired && !loadingOlder ? (
        <span
          className={styles.loadOlderStatus}
          data-load-older-status
          role="status"
        >
          {t("sessionOlderLoadContinuationRequired")}
        </span>
      ) : null}
      {(hasOlderMessages || conversationWindow.hiddenTurnCount > 0) && (
        <Button
          size="small"
          onClick={handleLoadOlder}
          busy={loadingOlder && conversationWindow.hiddenTurnCount === 0}
        >
          {loadingOlder && conversationWindow.hiddenTurnCount === 0
            ? t("sessionLoadingOlderMessages")
            : conversationWindow.hiddenTurnCount > 0
              ? t("sessionConversationLoadEarlierTurns", {
                  count: Math.min(
                    conversationViewTurnLimit,
                    conversationWindow.hiddenTurnCount,
                  ),
                })
              : t("sessionLoadOlderMessages")}
        </Button>
      )}
    </div>
  );
}
