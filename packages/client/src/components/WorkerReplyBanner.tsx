import type { WorkerReplyMode } from "../hooks/useWorkerReply";
import { useI18n } from "../i18n";
import type { ComponentProps } from "react";
import type { MessageInput } from "./MessageInput";
import { shortSessionId } from "../lib/workerQuestions";
import { Banner } from "./ui/Banner";
import { Button } from "./ui/Button";

/**
 * What the composer does differently meanwhile. Its commands, asides, queues,
 * recalled messages and attachments are all the boss session's, so none of
 * them is offered.
 */
export function workerReplyInput(
  mode: WorkerReplyMode | null,
): Partial<ComponentProps<typeof MessageInput>> {
  if (!mode) return {};
  return {
    draftNotice: <WorkerReplyBanner mode={mode} />,
    onSend: mode.send,
    primaryActionKind: "send",
    questionAside: undefined,
    onDone: undefined,
    turnRecall: undefined,
    onRecallLastSubmission: undefined,
    onCancelLatestDeferred: undefined,
    onQueue: undefined,
    onProjectQueue: undefined,
    onProjectQueueNewSession: undefined,
    onHoldBossStart: undefined,
    bangSupport: undefined,
    slashCommands: [],
    onCustomCommand: undefined,
    fileViewCommand: undefined,
    correctionActive: false,
    onCancelCorrection: undefined,
    attachments: [],
    onAttach: undefined,
    onAttachAudioMemo: undefined,
    onRemoveAttachment: undefined,
    uploadProgress: [],
    onBtwShortcut: undefined,
    promptSuggestion: undefined,
    onDismissPromptSuggestion: undefined,
    forkSummaryMode: undefined,
    onForkSummaryShortcut: undefined,
  };
}

/** Says in the composer that its text goes to another session. */
export function WorkerReplyBanner({ mode }: { mode: WorkerReplyMode }) {
  const { t } = useI18n();
  const { sessionId, sessionTitle } = mode.ask;
  const session = shortSessionId(sessionId);
  return (
    <Banner
      compact
      tone="warning"
      role="status"
      data-testid="worker-reply"
      actions={
        <Button variant="ghost" size="small" onClick={mode.cancel}>
          {t("asyncQuestionCancel")}
        </Button>
      }
    >
      {sessionTitle
        ? t("workerReplyingTitled", { session, title: sessionTitle })
        : t("workerReplying", { session })}
    </Banner>
  );
}
