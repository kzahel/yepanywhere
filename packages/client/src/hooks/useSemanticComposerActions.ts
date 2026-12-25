import { type RefObject, useCallback, useEffect, useRef } from "react";
import type { ClientSummarySourceKey } from "../lib/clientSourceIdentity";
import type { createSessionComposerSend } from "../lib/sessionComposerSend";
import {
  executeSemanticUiComposerAction,
  isSemanticUiActionHarnessEnabled,
  registerSemanticUiComposerExecutors,
} from "../lib/semanticUiActions";
import type { MessageSubmissionMetadata } from "../types/messageSubmission";

type ComposerSend = ReturnType<typeof createSessionComposerSend>;

/**
 * The composer's send and queue as stable callbacks that run the current
 * render's functions, registered with the semantic UI action harness.
 */
export function useSemanticComposerActions({
  clientSummarySourceKey,
  sessionId,
  handleSendRef,
  handleQueue,
}: {
  clientSummarySourceKey: ClientSummarySourceKey;
  sessionId: string;
  handleSendRef: RefObject<ComposerSend["handleSend"]>;
  handleQueue: ComposerSend["handleQueue"];
}) {
  const handleQueueRef = useRef(handleQueue);
  handleQueueRef.current = handleQueue;
  const executeComposerSend = useCallback(
    (text: string, metadata?: MessageSubmissionMetadata) =>
      handleSendRef.current(text, metadata),
    [handleSendRef],
  );
  const executeComposerDefer = useCallback(
    async (text: string, metadata?: MessageSubmissionMetadata) => {
      await handleQueueRef.current(text, metadata);
    },
    [],
  );
  useEffect(() => {
    if (!isSemanticUiActionHarnessEnabled()) return undefined;
    return registerSemanticUiComposerExecutors(
      clientSummarySourceKey,
      sessionId,
      {
        send: executeComposerSend,
        defer: executeComposerDefer,
      },
    );
  }, [
    clientSummarySourceKey,
    executeComposerDefer,
    executeComposerSend,
    sessionId,
  ]);
  const handleSemanticComposerSend = useCallback(
    (text: string, metadata?: MessageSubmissionMetadata) =>
      executeSemanticUiComposerAction(
        clientSummarySourceKey,
        sessionId,
        "send",
        text,
        metadata,
        executeComposerSend,
      ),
    [clientSummarySourceKey, executeComposerSend, sessionId],
  );
  const handleSemanticComposerDefer = useCallback(
    (text: string, metadata?: MessageSubmissionMetadata) =>
      executeSemanticUiComposerAction(
        clientSummarySourceKey,
        sessionId,
        "defer",
        text,
        metadata,
        executeComposerDefer,
      ),
    [clientSummarySourceKey, executeComposerDefer, sessionId],
  );
  return { handleSemanticComposerSend, handleSemanticComposerDefer };
}
