import type { ReactNode, RefObject } from "react";
import { BossSessionLinksProvider } from "../components/BossSessionLinksProvider";
import { SessionIssuesProvider } from "../components/SessionIssuesLink";
import { AsyncQuestionsProvider } from "../contexts/AsyncQuestionsContext";
import { WorkerReplyContext } from "../contexts/WorkerReplyContext";
import { SessionComposerProvider } from "../contexts/MobileSelectionReplyContext";
import { RoutedSessionContext } from "../contexts/RoutedSessionContext";
import type { DraftControls } from "../hooks/useDraftPersistence";
import type { useSession } from "../hooks/useSession";
import type { ClientSummarySourceKey } from "../lib/clientSourceIdentity";
import type { ComposerDraftSignal } from "../lib/composerDraftSignal";
import { embeddedFrameHoldsFocus } from "../lib/programmaticFocus";
import type { createSessionComposerSend } from "../lib/sessionComposerSend";
import type { SessionNavigationState } from "../lib/sessionNavigationState";
import { useSessionCollectionRecord } from "../lib/clientSummaryStore";
import { questionTarget } from "../lib/workerQuestions";
import type { useWorkerReply } from "../hooks/useWorkerReply";

/**
 * What the session page's own descendants read from context: async
 * questions, the router pin, quoting into the composer, and issues.
 */
export function SessionPageProviders({
  clientSummarySourceKey,
  projectId,
  sessionId,
  live: { session, processState, messages },
  navState,
  locationKey,
  composerDraftSignal,
  draftControlsRef,
  handleSendRef,
  insertQuotedSelection,
  startWorkerReply,
  children,
}: {
  clientSummarySourceKey: ClientSummarySourceKey;
  projectId: string;
  sessionId: string;
  live: Pick<
    ReturnType<typeof useSession>,
    "session" | "processState" | "messages"
  >;
  navState: SessionNavigationState;
  locationKey: string | undefined;
  composerDraftSignal: ComposerDraftSignal;
  draftControlsRef: RefObject<DraftControls | null>;
  handleSendRef: RefObject<
    ReturnType<typeof createSessionComposerSend>["handleSend"]
  >;
  insertQuotedSelection: (quotedText: string) => string | null;
  /** Null while the composer writes something else. */
  startWorkerReply: ReturnType<typeof useWorkerReply>["start"] | null;
  children: ReactNode;
}) {
  const record = useSessionCollectionRecord(sessionId);
  const asked = navState.asyncQuestion;
  return (
    <AsyncQuestionsProvider
      key={`${clientSummarySourceKey}:${sessionId}`}
      storageKey={`yep-async-questions:${clientSummarySourceKey}:${sessionId}`}
      target={
        asked && {
          // An address names only the place; the session's row knows the rest.
          ...(asked.title === undefined
            ? questionTarget(asked, record)
            : asked),
          token: locationKey ?? "keyless",
        }
      }
      draftSignal={composerDraftSignal}
      send={(text) =>
        handleSendRef.current(
          text,
          {
            composition: {},
            deliveryIntent:
              processState === "in-turn" || processState === "waiting-input"
                ? "steer"
                : "direct",
          },
          { preserveComposer: true, preserveScroll: true },
        )
      }
      quote={insertQuotedSelection}
      focusComposer={() => {
        // Runs after an answer's send settles, so the user may be in the app.
        if (!embeddedFrameHoldsFocus())
          draftControlsRef.current?.focus?.({ preventScroll: true });
      }}
    >
      <RoutedSessionContext value={session?.routerBinding ?? null}>
        <SessionComposerProvider insert={insertQuotedSelection}>
          <SessionIssuesProvider
            key={`${clientSummarySourceKey}:${projectId}:${sessionId}`}
            projectId={projectId}
            sessionId={sessionId}
            messageCount={messages.length}
          >
            <BossSessionLinksProvider
              projectId={projectId}
              sessionId={sessionId}
              draftControlsRef={draftControlsRef}
            >
              <WorkerReplyContext value={startWorkerReply}>
                {children}
              </WorkerReplyContext>
            </BossSessionLinksProvider>
          </SessionIssuesProvider>
        </SessionComposerProvider>
      </RoutedSessionContext>
    </AsyncQuestionsProvider>
  );
}
