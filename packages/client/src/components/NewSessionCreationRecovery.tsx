import type { RefObject } from "react";
import type { NavigateFunction } from "react-router-dom";
import type { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import type { useComposerDraftAttachments } from "../hooks/useComposerDraftAttachments";
import type { useDraftPersistence } from "../hooks/useDraftPersistence";
import { useI18n } from "../i18n";
import type {
  NewSessionAcceptedCreation,
  NewSessionStartDeps,
} from "../lib/newSessionStart";
import { sameAttachmentIds } from "../lib/sessionComposerAttachments";
import {
  getSessionCreation,
  type PendingCreation,
  pendingSessionCreationPrompt,
  settleSessionCreation,
} from "../lib/sessionCreation";
import styles from "./NewSessionForm.module.css";
import { SessionCreationRecovery } from "./SessionCreationRecovery";
import { Button } from "./ui/Button";

type DraftAttachments = ReturnType<typeof useComposerDraftAttachments>;

/**
 * The links to a session this form already created: one accepted while the
 * form showed something newer, and one whose response was lost.
 */
export function NewSessionCreationRecovery({
  acceptedCreation,
  attachmentsRef,
  basePath,
  clientSummarySourceKey,
  creationViewOwner,
  draftControls,
  isStarting,
  navigate,
  newSessionDraftKey,
  pendingUploadsRef,
  sourceTransport,
  textareaRef,
  username,
}: {
  acceptedCreation: NewSessionAcceptedCreation | null;
  attachmentsRef: DraftAttachments["attachmentsRef"];
  basePath: string;
  clientSummarySourceKey: string;
  creationViewOwner: NewSessionStartDeps["creationViewOwner"];
  draftControls: ReturnType<typeof useDraftPersistence>[2];
  isStarting: boolean;
  navigate: NavigateFunction;
  newSessionDraftKey: string;
  pendingUploadsRef: DraftAttachments["pendingUploadsRef"];
  sourceTransport: ReturnType<typeof useCurrentSourceRuntime>["transport"];
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  username: string | null;
}) {
  const { t } = useI18n();
  const storageKey = `ya-text-creation:${clientSummarySourceKey}:${username}:${newSessionDraftKey}`;
  const openCheckedCreation = async (pending: PendingCreation) => {
    const receipt = await getSessionCreation(
      sourceTransport,
      pending.requestId,
    );
    if (
      !creationViewOwner.current.active ||
      creationViewOwner.current.sourceKey !== clientSummarySourceKey ||
      creationViewOwner.current.accountKey !== username
    )
      return;
    const draftFilesUnchanged =
      pendingUploadsRef.current.size === 0 &&
      sameAttachmentIds(
        attachmentsRef.current,
        (pending.draftFileIds ?? []).map((id) => ({ id })),
      );
    const cleared =
      pending.draftText !== undefined &&
      draftFilesUnchanged &&
      draftControls.getDraft() === pending.draftText &&
      JSON.stringify(draftControls.getAttachmentState()) ===
        (pending.draftAttachments ?? "null")
        ? draftControls.captureSubmission?.().confirm()
        : false;
    if (
      cleared ||
      !draftFilesUnchanged ||
      (pending.draftText !== undefined &&
        (draftControls.getDraft() !== pending.draftText ||
          JSON.stringify(draftControls.getAttachmentState()) !==
            (pending.draftAttachments ?? "null")))
    )
      settleSessionCreation(storageKey, receipt.requestId);
    void navigate(
      `${basePath}/projects/${receipt.projectId}/sessions/${receipt.sessionId}`,
    );
  };
  return (
    <>
      {acceptedCreation &&
        acceptedCreation.sourceKey === clientSummarySourceKey &&
        acceptedCreation.accountKey === username && (
          <div role="status" className={styles.creationRecovery}>
            <span>
              {t(
                acceptedCreation.background
                  ? "sessionCreationBackgroundSaved"
                  : "sessionCreationNewerDraft",
              )}
            </span>
            <Button
              onClick={() =>
                navigate(
                  `${basePath}/projects/${acceptedCreation.projectId}/sessions/${acceptedCreation.sessionId}`,
                )
              }
            >
              {t("sessionCreationOpenSaved")}
            </Button>
          </div>
        )}
      <SessionCreationRecovery
        hidden={isStarting}
        storageKey={storageKey}
        checkLabel={t("sessionCreationCheckSaved")}
        onStartFresh={(pending) => {
          const saved = pendingSessionCreationPrompt(pending);
          if (!draftControls.getDraft() && saved) draftControls.setDraft(saved);
          textareaRef.current?.focus();
        }}
        onCheck={openCheckedCreation}
      />
    </>
  );
}
