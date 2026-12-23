import { useDeferredValue, useMemo } from "react";
import { placeSteersWhereReceived } from "../lib/steerPlacement";
import type { Message } from "../types";
import { useSteerPlacement } from "./useSteerPlacement";

/**
 * The messages a transcript renders: deferred behind typing while they belong
 * to the same loaded window, current at once when the window itself changed.
 */
export function useRenderedTranscriptMessages({
  activeWindowTrimRevision,
  firstMessageId,
  messages,
  olderMessagesCursor,
}: {
  activeWindowTrimRevision: number | undefined;
  firstMessageId: string | null | undefined;
  messages: Message[];
  olderMessagesCursor: string | null | undefined;
}): Message[] {
  const { steersWhereReceived } = useSteerPlacement();
  const snapshot = useMemo(
    () => ({
      activeWindowTrimRevision,
      firstMessageId,
      messages,
      olderMessagesCursor,
    }),
    [activeWindowTrimRevision, firstMessageId, messages, olderMessagesCursor],
  );
  const deferred = useDeferredValue(snapshot);
  const rendered =
    deferred.activeWindowTrimRevision === activeWindowTrimRevision &&
    deferred.firstMessageId === firstMessageId &&
    deferred.olderMessagesCursor === olderMessagesCursor
      ? deferred.messages
      : messages;
  return steersWhereReceived ? placeSteersWhereReceived(rendered) : rendered;
}
