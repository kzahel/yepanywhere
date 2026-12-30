import { type RefObject, useCallback, useEffect } from "react";
import { useI18n } from "../i18n";
import type { ComposerEditAvailabilityStore } from "../lib/composerDraftSignal";
import { collectSyncedSubmissionAttachments } from "../lib/draftSyncStorage";
import {
  type ComposerAttachment,
  isComposerStagedAttachment,
} from "../lib/sessionComposerAttachments";
import {
  collectComposerAttachmentsForSubmission as collectComposerAttachmentsForSubmissionHelper,
  materializeComposerAttachmentsForSubmission,
} from "../lib/sessionComposerSubmission";
import type { SourceTransport } from "../lib/transport/types";
import { useAttachmentUploadQuality } from "./useAttachmentUploadQuality";
import { useComposerDraftAttachments } from "./useComposerDraftAttachments";
import type { DraftControls } from "./useDraftPersistence";
import type { useProject } from "./useProjects";
import type { useServerSettings } from "./useServerSettings";
import type { useSession } from "./useSession";
import type { useVersion } from "./useVersion";

type VersionState = ReturnType<typeof useVersion>;

/**
 * The session composer's draft attachments, and what a submission carries of
 * them: waiting for uploads (and files another tab synced), then
 * materializing staged files in this session. Attachments and uploads also
 * hold back transcript edits that would replace the composer's content.
 */
export function useSessionComposerAttachments({
  projectId,
  sessionId,
  sessionDraftKey,
  draftControlsRef,
  sourceTransport,
  versionInfo,
  versionError,
  project,
  serverSettings,
  mainComposerForAside,
  composerEditAvailabilityStore,
  updatePendingMessage,
}: {
  projectId: string;
  sessionId: string;
  sessionDraftKey: string;
  draftControlsRef: RefObject<DraftControls | null>;
  sourceTransport: SourceTransport;
  versionInfo: VersionState["version"];
  versionError: VersionState["error"];
  project: ReturnType<typeof useProject>["project"];
  serverSettings: ReturnType<typeof useServerSettings>["settings"];
  mainComposerForAside: boolean;
  composerEditAvailabilityStore: ComposerEditAvailabilityStore;
  updatePendingMessage: ReturnType<typeof useSession>["updatePendingMessage"];
}) {
  const { t } = useI18n();
  const [attachmentQuality] = useAttachmentUploadQuality();
  const {
    attachments,
    attachmentsRef,
    uploadProgress,
    pendingUploadsRef,
    setComposerAttachments,
    uploadFiles,
    takeFiles,
    removeAttachment: handleRemoveAttachment,
    hydrateDraftAttachments,
  } = useComposerDraftAttachments({
    draftControlsRef,
    draftKey: sessionDraftKey,
    hydrationEnabled: !mainComposerForAside,
    sourceTransport,
    versionInfo,
    versionFailed: Boolean(versionError),
  });
  useEffect(() => {
    composerEditAvailabilityStore.setExternalBlockers(
      attachments.length > 0,
      uploadProgress.length > 0,
    );
  }, [
    attachments.length,
    composerEditAvailabilityStore,
    uploadProgress.length,
  ]);
  const materializeComposerAttachments = useCallback(
    (composerAttachments: readonly ComposerAttachment[]) =>
      materializeComposerAttachmentsForSubmission({
        attachments: composerAttachments,
        sourceTransport,
        projectId,
        sessionId,
      }),
    [sourceTransport, projectId, sessionId],
  );

  const collectComposerAttachmentsForSubmission = useCallback(
    async (options?: { pendingMessageId?: string; detach?: boolean }) => {
      const collectRendez =
        !mainComposerForAside &&
        (attachmentsRef.current.some(
          (attachment) =>
            isComposerStagedAttachment(attachment) &&
            attachment.rendezPath !== undefined,
        ) ||
          (serverSettings?.rendez?.projects[project?.path ?? ""] ??
            serverSettings?.rendez?.enabled ??
            false));
      return collectComposerAttachmentsForSubmissionHelper({
        currentAttachments: attachmentsRef.current,
        detach: options?.detach,
        pendingUploads: [...pendingUploadsRef.current.values()],
        setComposerAttachments,
        pendingMessageId: options?.pendingMessageId,
        updatePendingMessage,
        uploadingStatus: t("sessionUploading"),
        uploadFailureMessage: t("composerAttachmentUploadFailed"),
        collectSyncedAttachments: collectRendez
          ? () => collectSyncedSubmissionAttachments(sessionDraftKey)
          : undefined,
      });
    },
    [
      mainComposerForAside,
      serverSettings?.rendez,
      project?.path,
      sessionDraftKey,
      setComposerAttachments,
      t,
      updatePendingMessage,
    ],
  );

  return {
    attachmentQuality,
    attachments,
    attachmentsRef,
    uploadProgress,
    pendingUploadsRef,
    setComposerAttachments,
    uploadFiles,
    takeFiles,
    handleRemoveAttachment,
    hydrateDraftAttachments,
    materializeComposerAttachments,
    collectComposerAttachmentsForSubmission,
  };
}
