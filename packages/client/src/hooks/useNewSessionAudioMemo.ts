import { useRef, useState } from "react";
import type { useI18n } from "../i18n";
import type { NewSessionStartHandler } from "../lib/newSessionStart";
import type { ComposerAttachment } from "../lib/sessionComposerAttachments";
import type { useComposerDraftAttachments } from "./useComposerDraftAttachments";
import type { useDraftPersistence } from "./useDraftPersistence";

type DraftAttachments = ReturnType<typeof useComposerDraftAttachments>;

/**
 * The New Session audio memo: whether its panel is open, and the recorded
 * file as it uploads, starts the session, or is dropped again.
 */
export function useNewSessionAudioMemo({
  addPendingFiles,
  attachmentsRef,
  cancelUpload,
  draftControls,
  handleStartSession,
  removeAttachment,
  t,
}: {
  addPendingFiles: (
    files: readonly File[],
    onUploadStarted?: (uploadId: string, file: File) => void,
  ) => Promise<(ComposerAttachment | null)[]>;
  attachmentsRef: DraftAttachments["attachmentsRef"];
  cancelUpload: DraftAttachments["cancelUpload"];
  draftControls: ReturnType<typeof useDraftPersistence>[2];
  handleStartSession: NewSessionStartHandler;
  removeAttachment: DraftAttachments["removeAttachment"];
  t: ReturnType<typeof useI18n>["t"];
}) {
  const [audioMemoOpen, setAudioMemoOpen] = useState(false);
  // The committed audio memo: its file, and its upload or attachment.
  const memoRef = useRef<{
    file: File;
    uploadId: string | null;
    attachmentId: string | null;
  } | null>(null);
  const dropMemo = () => {
    const memo = memoRef.current;
    memoRef.current = null;
    if (!memo) return;
    if (
      memo.attachmentId &&
      attachmentsRef.current.some((file) => file.id === memo.attachmentId)
    )
      removeAttachment(memo.attachmentId);
    else if (!memo.attachmentId && memo.uploadId) cancelUpload(memo.uploadId);
  };
  const cancelAudioMemo = () => {
    dropMemo();
    setAudioMemoOpen(false);
  };
  const commitAudioMemo = async (file: File, transcript: string) => {
    const shown = memoRef.current;
    if (
      shown?.file !== file ||
      !attachmentsRef.current.some((item) => item.id === shown.attachmentId)
    ) {
      // A new recording replaces the earlier memo, as the panel's
      // Restart promises; the memo uploads before the start, as on the
      // session page (docs/tactical/188, item 23).
      dropMemo();
      const memo = { file, uploadId: null, attachmentId: null } as {
        file: File;
        uploadId: string | null;
        attachmentId: string | null;
      };
      memoRef.current = memo;
      const [uploaded] = await addPendingFiles([file], (uploadId) => {
        memo.uploadId = uploadId;
      });
      if (!uploaded) {
        if (memoRef.current === memo) memoRef.current = null;
        throw new Error(t("audioMemoUploadFailed"));
      }
      memo.attachmentId = uploaded.id;
    }
    const suffix = transcript.trim()
      ? `🎤 ${t("audioMemoTranscriptSuffix")}\n${transcript.trim()}`
      : "";
    const text =
      [draftControls.getDraft().trimEnd(), suffix]
        .filter(Boolean)
        .join("\n\n") || `🎤 ${t("audioMemoTitle")}`;
    if (!(await handleStartSession(text, false, true)))
      throw new Error(t("composerMemoCannotStart"));
  };
  return { audioMemoOpen, setAudioMemoOpen, cancelAudioMemo, commitAudioMemo };
}
