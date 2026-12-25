import {
  type ChangeEvent,
  type ClipboardEvent,
  useCallback,
  useEffect,
  useRef,
} from "react";
import type { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import type { useI18n } from "../i18n";
import { getClipboardFiles } from "../lib/composerKeys";
import { materializeComposerAttachmentsForSubmission } from "../lib/sessionComposerSubmission";
import type { Project } from "../types";
import {
  getAttachmentUploadProfile,
  type useAttachmentUploadQuality,
} from "./useAttachmentUploadQuality";
import type { useComposerDraftAttachments } from "./useComposerDraftAttachments";
import type { useNewSessionOptions } from "./useNewSessionOptions";

type DraftAttachments = ReturnType<typeof useComposerDraftAttachments>;
type NewSessionOptions = ReturnType<typeof useNewSessionOptions>;

/**
 * Files entering the New Session composer, from the picker, a paste or an
 * incoming share, and handing them to the created session once their uploads
 * finish.
 */
export function useNewSessionFileIntake({
  allowAttachments,
  attachmentQuality,
  attachmentsRef,
  historyScope,
  incomingShareFiles,
  pendingUploadsRef,
  projectId,
  projectInput,
  selectedModel,
  selectedProject,
  selectedProviderInfo,
  sourceTransport,
  t,
  uploadFiles,
}: {
  allowAttachments: boolean;
  attachmentQuality: ReturnType<typeof useAttachmentUploadQuality>[0];
  attachmentsRef: DraftAttachments["attachmentsRef"];
  historyScope: string | null;
  incomingShareFiles: readonly File[] | undefined;
  pendingUploadsRef: DraftAttachments["pendingUploadsRef"];
  projectId: string | undefined;
  projectInput: string;
  selectedModel: NewSessionOptions["selectedModel"];
  selectedProject: Project | null | undefined;
  selectedProviderInfo: NewSessionOptions["selectedProviderInfo"];
  sourceTransport: ReturnType<typeof useCurrentSourceRuntime>["transport"];
  t: ReturnType<typeof useI18n>["t"];
  uploadFiles: DraftAttachments["uploadFiles"];
}) {
  const addPendingFiles = useCallback(
    (
      files: readonly File[],
      onUploadStarted?: (uploadId: string, file: File) => void,
    ) =>
      uploadFiles(files, {
        imageProfile: getAttachmentUploadProfile(
          attachmentQuality,
          selectedProviderInfo,
          selectedModel,
        ),
        history: historyScope
          ? {
              scope: historyScope,
              origin: {
                projectId,
                projectName: selectedProject?.name ?? projectInput,
              },
            }
          : null,
        onUploadStarted,
      }),
    [
      uploadFiles,
      attachmentQuality,
      selectedProviderInfo,
      selectedModel,
      historyScope,
      projectId,
      selectedProject?.name,
      projectInput,
    ],
  );

  const consumedIncomingShareFilesRef = useRef<readonly File[] | null>(null);
  useEffect(() => {
    if (
      !allowAttachments ||
      !incomingShareFiles?.length ||
      consumedIncomingShareFilesRef.current === incomingShareFiles
    ) {
      return;
    }
    consumedIncomingShareFilesRef.current = incomingShareFiles;
    void addPendingFiles(incomingShareFiles);
  }, [addPendingFiles, allowAttachments, incomingShareFiles]);

  const handleFileSelect = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files?.length) return;

    void addPendingFiles(Array.from(files));
    e.target.value = ""; // Reset for re-selection
  };

  const resolvePendingAttachmentsForSession = useCallback(
    async (activeProjectId: string, sessionId: string) => {
      const uploads = [...pendingUploadsRef.current.values()];
      if (uploads.length > 0) {
        const results = await Promise.all(uploads);
        if (results.some((result) => result === null))
          throw new Error(t("sessionDraftAttachmentsUnavailable"));
      }
      return materializeComposerAttachmentsForSubmission({
        attachments: attachmentsRef.current,
        sourceTransport,
        projectId: activeProjectId,
        sessionId,
      });
    },
    [attachmentsRef, pendingUploadsRef, sourceTransport, t],
  );

  const handlePaste = (e: ClipboardEvent) => {
    const files = getClipboardFiles(e);
    if (files.length > 0) {
      e.preventDefault();
      void addPendingFiles(files);
    }
  };

  return {
    addPendingFiles,
    handleFileSelect,
    handlePaste,
    resolvePendingAttachmentsForSession,
  };
}
