import { useCallback, useEffect, useRef } from "react";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import type { SessionDetailCoordinator } from "../lib/sessionDetail/sessionDetailCoordinator";
import { selectSessionDetailMessages } from "../lib/sessionDetail/selectors";
import type { Message } from "../types";

const SAME_ID_STREAM_REPLACEMENT_DELAY_MS = 100;

/**
 * Holds a stream message that replaces an already published row briefly, so a
 * run of same-id replacements publishes only its latest. Any other message
 * publishes the held one first, and unmounting publishes it too.
 */
export function useSameIdStreamReplacement(
  coordinator: SessionDetailCoordinator,
  processStreamMessage: (
    incoming: Message,
    fromBufferedReplay?: boolean,
  ) => void,
): {
  flushPendingStreamMessage: () => void;
  handleStreamMessageEvent: (incoming: Message) => void;
} {
  const pendingStreamReplacementRef = useRef<{
    message: Message;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const flushPendingStreamMessage = useCallback(() => {
    const pending = pendingStreamReplacementRef.current;
    if (!pending) return;
    pendingStreamReplacementRef.current = null;
    clearTimeout(pending.timer);
    processStreamMessage(pending.message);
  }, [processStreamMessage]);

  // Handle stream message event (with buffering)
  const handleStreamMessageEvent = useCallback(
    (incoming: Message) => {
      const incomingId = getMessageId(incoming);
      const pending = pendingStreamReplacementRef.current;
      if (pending && getMessageId(pending.message) !== incomingId) {
        flushPendingStreamMessage();
      }

      const currentMessages = coordinator.readSelected(
        selectSessionDetailMessages,
      );
      const replacesPublishedMessage =
        incoming._isStreaming !== true &&
        incomingId.length > 0 &&
        currentMessages?.some(
          (message) => getMessageId(message) === incomingId,
        ) === true;
      if (replacesPublishedMessage) {
        const currentPending = pendingStreamReplacementRef.current;
        if (
          currentPending &&
          getMessageId(currentPending.message) === incomingId
        ) {
          currentPending.message = incoming;
          return;
        }
        pendingStreamReplacementRef.current = {
          message: incoming,
          timer: setTimeout(
            flushPendingStreamMessage,
            SAME_ID_STREAM_REPLACEMENT_DELAY_MS,
          ),
        };
        return;
      }
      coordinator.handleStreamMessage(incoming, processStreamMessage);
    },
    [coordinator, flushPendingStreamMessage, processStreamMessage],
  );

  useEffect(() => flushPendingStreamMessage, [flushPendingStreamMessage]);

  return { flushPendingStreamMessage, handleStreamMessageEvent };
}
