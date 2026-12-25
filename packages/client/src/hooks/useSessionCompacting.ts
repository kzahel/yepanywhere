import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type CompactBoundarySnapshot,
  compactBoundaryAdvancedSince,
  getCompactBoundarySnapshot,
} from "../lib/sessionDetail/compactBoundaryProgress";
import type { Message, SessionStatus } from "../types";

/** Whether the session's context is being compressed. */
export function useSessionCompacting({
  sessionId,
  status,
  messages,
  messagesRef,
  messagesLoadingRef,
}: {
  sessionId: string;
  status: SessionStatus;
  messages: Message[];
  messagesRef: RefObject<Message[]>;
  messagesLoadingRef: RefObject<boolean>;
}) {
  // Compacting state - true when context is being compressed. The setter below
  // records a transcript baseline so JSONL catch-up can clear only compactions
  // that completed after the current local compacting attempt began.
  const [isCompacting, setIsCompactingState] = useState(false);
  const compactBoundaryBaselineRef = useRef<CompactBoundarySnapshot | null>(
    null,
  );
  const canReconcileCompactingFromMessagesRef = useRef(false);

  const setIsCompacting = useCallback(
    (value: boolean | ((previous: boolean) => boolean)) => {
      setIsCompactingState((previous) => {
        const next = typeof value === "function" ? value(previous) : value;

        if (next && !previous) {
          compactBoundaryBaselineRef.current = getCompactBoundarySnapshot(
            messagesRef.current,
          );
          canReconcileCompactingFromMessagesRef.current =
            !messagesLoadingRef.current;
        } else if (!next) {
          compactBoundaryBaselineRef.current = null;
          canReconcileCompactingFromMessagesRef.current = false;
        }

        return next;
      });
    },
    [messagesRef, messagesLoadingRef],
  );

  // Centralized stale-spinner reconciliation. Live provider events still start
  // the spinner, but durable/session snapshots must be able to disprove it
  // after mobile sleep or a missed WebSocket frame.
  useEffect(() => {
    if (!isCompacting) {
      return;
    }

    if (status.owner !== "self") {
      setIsCompacting(false);
      return;
    }

    if (!canReconcileCompactingFromMessagesRef.current) {
      return;
    }

    const currentSnapshot = getCompactBoundarySnapshot(messages);
    if (
      compactBoundaryAdvancedSince(
        currentSnapshot,
        compactBoundaryBaselineRef.current,
      )
    ) {
      setIsCompacting(false);
    }
  }, [isCompacting, messages, setIsCompacting, status.owner]);

  useEffect(() => {
    void sessionId;
    setIsCompacting(false);
  }, [sessionId, setIsCompacting]);

  return { isCompacting, setIsCompacting };
}
