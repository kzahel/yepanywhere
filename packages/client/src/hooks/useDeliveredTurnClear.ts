import { useState } from "react";
import type { NonHumanUserTurn } from "@yep-anywhere/shared";
import { useOptionalToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import { acknowledgeDeliveredTurn } from "../lib/deliveredTurnAcknowledgement";

/**
 * A row's pending cross-session delivery, with a right-click that clears it
 * without opening the session. The flag hides at once and returns if the
 * write fails; only that exact turn is hidden, so a newer delivery still shows.
 */
export function useDeliveredTurnClear({
  sessionId,
  turn,
  hasOwnSource,
  onAcknowledgeTurn,
}: {
  sessionId: string;
  turn: NonHumanUserTurn | null | undefined;
  /** The row came from a named source, so the current host is not its own. */
  hasOwnSource: boolean;
  onAcknowledgeTurn: ((messageId: string) => Promise<void>) | undefined;
}) {
  const { t } = useI18n();
  const showToast = useOptionalToastContext()?.showToast;
  const [clearedId, setClearedId] = useState<string>();
  const write =
    onAcknowledgeTurn ??
    (hasOwnSource
      ? undefined
      : (messageId: string) => acknowledgeDeliveredTurn(sessionId, messageId));

  const clear = async (messageId: string) => {
    if (!write) return;
    setClearedId(messageId);
    try {
      await write(messageId);
    } catch {
      setClearedId(undefined);
      showToast?.(t("nonHumanUserTurnClearFailed"), "error");
    }
  };

  const onContextMenu = (event: React.MouseEvent<HTMLAnchorElement>) => {
    // A touch long press also raises contextmenu; it keeps the native link menu.
    const { pointerType } = event.nativeEvent as PointerEvent;
    if (!turn || !write || pointerType === "touch") return;
    event.preventDefault();
    event.stopPropagation();
    void clear(turn.messageId);
  };

  return {
    pendingTurn: turn && turn.messageId === clearedId ? null : turn,
    onContextMenu,
  };
}
