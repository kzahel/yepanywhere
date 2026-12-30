import type {
  PermissionMode,
  ProjectQueueStagedAttachments,
  ProviderName,
  QueuedYaCommand,
  ThinkingOption,
  UploadedFile,
} from "@yep-anywhere/shared";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { NavigateFunction } from "react-router-dom";
import { api, type VersionInfo } from "../api/client";
import type { ChosenNewSessionQueueTarget } from "../components/NewSessionQueueOptions";
import type { useToastContext } from "../contexts/ToastContext";
import type { DraftControls } from "../hooks/useDraftPersistence";
import {
  getModelSetting,
  getShowThinkingSetting,
} from "../hooks/useModelSettings";
import type { useSession } from "../hooks/useSession";
import type { TranslationFn } from "../i18n";
import type { MessageSubmissionMetadata } from "../types/messageSubmission";
import { logSessionUiTrace } from "./diagnostics/uiTrace";
import { createLegacySession } from "./legacySessionCreation";
import {
  getEstimatedServerOffsetMs,
  getServerClockTimestamp,
} from "./serverClock";
import {
  type ComposerAttachment,
  isComposerStagedAttachment,
  revokeAttachmentPreviewUrls,
  toPersistedStagedAttachmentRef,
} from "./sessionComposerAttachments";
import {
  type DerivedNewSessionSettings,
  deriveComposerNewSessionSettings,
  planProjectQueue,
  type ProjectQueueTargetType,
  projectQueueQueuedMessage,
  resolveProjectQueueCommand,
} from "./sessionComposerSendDecisions";
import {
  ComposerAttachmentUploadError,
  materializeComposerAttachmentsForSubmission,
  type PreparedComposerSubmission,
  splitComposerAttachmentsForSubmission,
  stageComposerAttachmentsForNewSession,
} from "./sessionComposerSubmission";
import {
  acceptSessionCreation,
  pendingSessionCreation,
  settleSessionCreation,
} from "./sessionCreation";
import { joinDraftTexts } from "./draftEnvelope";
import { returnToSessionDraft } from "./sessionDraftStorage";
import { recordSessionInteraction } from "./sessionInteractionOrder";
import { createSessionNavigationState } from "./sessionNavigationState";
import type { sessionResumeOverrides } from "./sessionResumeSettings";
import type {
  SourceSummaryRuntime,
  YaSourceRuntime,
} from "./sourceRuntimeTypes";
import type { SourceTransport } from "./transport/types";

type SessionState = ReturnType<typeof useSession>;

/** What `captureCreationView` records and `ownsCreationView` compares. */
interface SessionCreationView {
  key: string;
  href: string;
  historyIndex: unknown;
  activation: number | undefined;
}

/** The session page values the composer's Project Queue path reads. */
export interface SessionComposerProjectQueueDeps {
  projectId: string;
  sessionId: string;
  t: TranslationFn;
  showToast: ReturnType<typeof useToastContext>["showToast"];
  basePath: string;
  sourceRuntime: YaSourceRuntime;
  sourceSummary: SourceSummaryRuntime;
  sourceTransport: SourceTransport;
  versionInfo: VersionInfo | null;
  creationPrincipalResolved: boolean;
  creationKey: string;
  captureCreationView: () => SessionCreationView;
  ownsCreationView: (token: SessionCreationView) => boolean;
  setCreationRecovery: Dispatch<
    SetStateAction<{
      key: string;
      requestId: string;
      accepted?: boolean;
    } | null>
  >;
  navigate: NavigateFunction;
  session: SessionState["session"];
  actualSessionId: SessionState["actualSessionId"];
  permissionMode: PermissionMode;
  effectiveProvider: ProviderName | undefined;
  draftControlsRef: RefObject<DraftControls | null>;
  attachmentsRef: RefObject<ComposerAttachment[]>;
  pendingUploadsRef: RefObject<Map<string, Promise<ComposerAttachment | null>>>;
  setComposerAttachments: (
    updater:
      | ComposerAttachment[]
      | ((previous: readonly ComposerAttachment[]) => ComposerAttachment[]),
    options?: {
      persistDraft?: boolean;
      revokeRemovedPreviewUrls?: boolean;
    },
  ) => void;
  materializeComposerAttachments: (
    composerAttachments: readonly ComposerAttachment[],
  ) => Promise<UploadedFile[]>;
  supportsRewind: boolean;
  supportsFileViewCommand: boolean;
  getImplicitComposerThinking: () => ThinkingOption | undefined;
  getResumeSettings: (
    explicitThinking?: ThinkingOption,
  ) => ReturnType<typeof sessionResumeOverrides>;
  collectComposerAttachmentsForSubmission: (options?: {
    pendingMessageId?: string;
    detach?: boolean;
  }) => Promise<ComposerAttachment[]>;
  // Declared later in the page, so it passes a wrapper that calls this
  // render's callback when a send runs.
  clearQuoteAnchors: () => void;
}

/** One submission, from the decisions that shaped it to its attachments. */
interface ProjectQueueSubmission {
  text: string;
  targetType: ProjectQueueTargetType;
  prepared: PreparedComposerSubmission;
  yaCommand: QueuedYaCommand | undefined;
  plan: ReturnType<typeof planProjectQueue<ProviderName | undefined>>;
  newSessionTarget: ChosenNewSessionQueueTarget | undefined;
  derivedSettings: DerivedNewSessionSettings;
  thinking: ThinkingOption | undefined;
  showThinking: ReturnType<typeof getShowThinkingSetting>;
  actionAtMs: number;
  clientTimestamp: number;
  creationView: SessionCreationView;
  /** The draft a durable creation clears once the server accepts it. */
  acceptedInput:
    | ReturnType<NonNullable<DraftControls["captureSubmission"]>>
    | undefined;
  /** Follows collection, so a failure restores what was collected so far. */
  currentAttachments: ComposerAttachment[];
  submittedFileIds: string[];
  submittedAttachmentState: string;
}

function draftAttachmentRefs(deps: SessionComposerProjectQueueDeps): string {
  return JSON.stringify(
    deps.draftControlsRef.current?.getAttachmentState()?.refs ?? [],
  );
}

function composerHoldsFiles(
  deps: SessionComposerProjectQueueDeps,
  fileIds: readonly string[],
): boolean {
  return (
    !deps.pendingUploadsRef.current.size &&
    deps.attachmentsRef.current.map((file) => file.id).join("\0") ===
      fileIds.join("\0")
  );
}

/** A durable creation stops touching the page once the user has left it. */
function leftCreationView(
  deps: SessionComposerProjectQueueDeps,
  { plan, creationView }: ProjectQueueSubmission,
): boolean {
  return plan.canonicalCreation && !deps.ownsCreationView(creationView);
}

/** Gives back text that was not sent, ahead of what was typed since. */
function returnDraft(deps: SessionComposerProjectQueueDeps, text: string) {
  const controls = deps.draftControlsRef.current;
  if (!controls) return;
  const next = controls.getDraft();
  // Ends the submission that clearing the composer began. Left open, its text
  // would join whichever draft is next restored after a failure.
  controls.restoreFromStorage();
  controls.setDraft(joinDraftTexts(text, next));
}

/**
 * A start under the boss leaves the user on the page, who may write, send or
 * leave before the server answers. So the press takes the draft and its files
 * for good, and only a failure brings them back (`returnBossStart`).
 */
function takeBossStart(
  deps: SessionComposerProjectQueueDeps,
  submission: ProjectQueueSubmission,
): void {
  const controls = deps.draftControlsRef.current;
  // Text dictated before the press can arrive once the next draft has begun,
  // and then it is that draft which is saved.
  const nextBegun = !!controls?.getDraft();
  // Clearing the composer began a submission that includes the files. It ends
  // here, and one without them begins: only what was captured can be confirmed.
  if (nextBegun) controls?.confirmInputClear();
  else controls?.captureSubmission?.().cancel();
  // Collection has taken the files off the composer; the saved draft follows.
  deps.setComposerAttachments((current) => [...current]);
  if (!nextBegun) submission.acceptedInput = controls?.captureSubmission?.();
}

function returnBossStart(
  deps: SessionComposerProjectQueueDeps,
  submission: ProjectQueueSubmission,
): void {
  const { currentAttachments: files, text } = submission;
  if (!leftCreationView(deps, submission)) {
    returnDraft(deps, text);
    deps.setComposerAttachments((current) => [
      ...files.filter(({ id }) => !current.some((file) => file.id === id)),
      ...current,
    ]);
    return;
  }
  submission.acceptedInput?.cancel();
  returnToSessionDraft(
    { sourceKey: deps.sourceRuntime.sourceKey, sessionId: deps.sessionId },
    text,
    splitComposerAttachmentsForSubmission(files).draftState,
  );
}

/** Decides the submission, or restores the draft and says why it cannot go. */
function beginProjectQueueSubmission(
  deps: SessionComposerProjectQueueDeps,
  prepareComposerSubmission: (
    text: string,
  ) => PreparedComposerSubmission | null,
  text: string,
  targetType: ProjectQueueTargetType,
  metadata: MessageSubmissionMetadata | undefined,
  newSessionTarget: ChosenNewSessionQueueTarget | undefined,
): ProjectQueueSubmission | null {
  const { attachmentsRef, draftControlsRef, session, showToast, t } = deps;
  const command = resolveProjectQueueCommand({
    text,
    targetType,
    rewindSupported: deps.supportsRewind,
    fileViewSupported: deps.supportsFileViewCommand,
    attachmentCount: attachmentsRef.current.length,
    pendingUploadCount: deps.pendingUploadsRef.current.size,
    t,
  });
  if (command.kind === "refuse") {
    returnDraft(deps, text);
    showToast(command.message, "error");
    return null;
  }
  const prepared =
    command.kind === "queueable"
      ? command.prepared
      : prepareComposerSubmission(text);
  if (!prepared) {
    return null;
  }
  const plan = planProjectQueue<ProviderName | undefined>({
    prepared,
    metadata,
    targetType,
    newSessionTarget,
    projectId: deps.projectId,
    provider: deps.effectiveProvider,
    sessionModel: session?.model,
    defaultModel: getModelSetting,
    version: deps.versionInfo,
  });
  const thinking = prepared.thinking ?? deps.getImplicitComposerThinking();
  const showThinking = getShowThinkingSetting();
  const actionAtMs = Date.now();
  const clientTimestamp = getServerClockTimestamp(actionAtMs);
  // Queuing to this session orders the sidebar like sending to it.
  if (targetType === "existing-session") {
    recordSessionInteraction(
      deps.sourceRuntime.sourceKey,
      deps.actualSessionId,
      actionAtMs,
    );
  }
  if (plan.canonicalCreation && !deps.creationPrincipalResolved) {
    draftControlsRef.current?.restoreFromStorage();
    return null;
  }
  const derived =
    targetType === "new-session"
      ? deriveComposerNewSessionSettings({
          session,
          keepsProvider: plan.keepsProvider,
          newSessionProvider: plan.newSessionProvider,
          queued: !plan.startsNow,
          version: deps.versionInfo,
        })
      : { settings: {} };
  if ("refuse" in derived) {
    returnDraft(deps, text);
    showToast(t(derived.refuse), "error");
    return null;
  }
  const creationView = deps.captureCreationView();
  const acceptedInput =
    plan.canonicalCreation && !newSessionTarget?.underBoss
      ? draftControlsRef.current?.captureSubmission?.()
      : undefined;
  const currentAttachments = [...attachmentsRef.current];
  return {
    text,
    targetType,
    prepared,
    yaCommand: command.kind === "queueable" ? command.yaCommand : undefined,
    plan,
    newSessionTarget,
    derivedSettings: derived.settings,
    thinking,
    showThinking,
    actionAtMs,
    clientTimestamp,
    creationView,
    acceptedInput,
    currentAttachments,
    submittedFileIds: currentAttachments.map((file) => file.id),
    submittedAttachmentState: draftAttachmentRefs(deps),
  };
}

/**
 * Collects the submission's files, staging them for a new session. Returns
 * false when a durable creation's page was left meanwhile.
 */
async function collectSubmissionAttachments(
  deps: SessionComposerProjectQueueDeps,
  submission: ProjectQueueSubmission,
): Promise<boolean> {
  const { draftControlsRef } = deps;
  const { canonicalCreation } = submission.plan;
  const underBoss = !!submission.newSessionTarget?.underBoss;
  const collection = deps.collectComposerAttachmentsForSubmission({
    detach: !canonicalCreation || underBoss,
  });
  if (underBoss) takeBossStart(deps, submission);
  submission.currentAttachments = await collection;
  if (!underBoss && leftCreationView(deps, submission)) return false;
  if (submission.targetType !== "new-session") return true;

  const selected = submission.currentAttachments;
  const staged = await stageComposerAttachmentsForNewSession({
    attachments: selected,
    sourceTransport: deps.sourceTransport,
    sourceProjectId: deps.projectId,
  });
  submission.currentAttachments = staged;
  if (underBoss) {
    submission.submittedFileIds = staged.map((file) => file.id);
    submission.submittedAttachmentState = JSON.stringify(
      splitComposerAttachmentsForSubmission(staged).draftState?.refs ?? [],
    );
    return true;
  }
  if (!canonicalCreation) return true;
  if (leftCreationView(deps, submission)) return false;

  const replacements = new Map(
    selected.map((file, index) => [file.id, staged[index]!]),
  );
  deps.setComposerAttachments((current) =>
    current.map((file) => replacements.get(file.id) ?? file),
  );
  submission.submittedFileIds = staged.map((file) => file.id);
  submission.submittedAttachmentState = draftAttachmentRefs(deps);
  if (
    composerHoldsFiles(deps, submission.submittedFileIds) &&
    draftControlsRef.current?.getDraft() === submission.acceptedInput?.text
  )
    submission.acceptedInput = draftControlsRef.current?.captureSubmission?.();
  return true;
}

/** The launch settings a new session takes, started now or from the queue. */
function newSessionOptions(
  deps: SessionComposerProjectQueueDeps,
  submission: ProjectQueueSubmission,
) {
  const { plan, prepared } = submission;
  const preset = submission.newSessionTarget?.underBoss?.options;
  if (preset) {
    const { sandboxLevel } = submission.derivedSettings;
    return {
      ...preset,
      ...(prepared.thinking ? { thinking: prepared.thinking } : {}),
      ...submission.derivedSettings,
      // A confined session cannot run a side session for its recap.
      ...(sandboxLevel && preset.recapMode === "side-session"
        ? { recapMode: "off" as const }
        : {}),
    };
  }
  return {
    mode: deps.permissionMode,
    model: plan.newSessionModel,
    thinking: plan.keepsProvider ? submission.thinking : prepared.thinking,
    showThinking: submission.showThinking,
    provider: plan.newSessionProvider,
    executor: plan.keepsProvider ? deps.session?.executor : undefined,
    ...submission.derivedSettings,
  };
}

function stagedCreationRef(file: ComposerAttachment) {
  if (!isComposerStagedAttachment(file))
    throw new Error("New session files must be staged before admission");
  return toPersistedStagedAttachmentRef(file);
}

function requestNewSession(
  deps: SessionComposerProjectQueueDeps,
  submission: ProjectQueueSubmission,
) {
  const { sourceTransport } = deps;
  const { clientTimestamp, currentAttachments, plan, prepared } = submission;
  const options = newSessionOptions(deps, submission);
  const metadata = { ...plan.metadata, deliveryIntent: "direct" as const };
  return plan.canonicalCreation
    ? acceptSessionCreation(
        sourceTransport,
        deps.creationKey,
        plan.queueProjectId,
        prepared.outgoingText,
        options,
        clientTimestamp,
        metadata,
        submission.acceptedInput?.draftText ?? submission.text,
        currentAttachments.length
          ? currentAttachments.map(stagedCreationRef)
          : undefined,
        submission.submittedAttachmentState,
        submission.submittedFileIds,
      )
    : createLegacySession({
        version: deps.versionInfo,
        api,
        projectId: plan.queueProjectId,
        message: prepared.outgoingText,
        options,
        clientTimestamp,
        metadata,
        materialize: currentAttachments.length
          ? (projectId, sessionId) =>
              materializeComposerAttachmentsForSubmission({
                attachments: currentAttachments,
                sourceTransport,
                projectId,
                sessionId,
              })
          : undefined,
      });
}

/**
 * Clears the composer after a durable creation was accepted. Returns false
 * when the page keeps its draft, because it was left or edited meanwhile.
 */
function settleAcceptedCreation(
  deps: SessionComposerProjectQueueDeps,
  submission: ProjectQueueSubmission,
  requestId: string | undefined,
): boolean {
  if (leftCreationView(deps, submission)) return false;
  const cleared =
    composerHoldsFiles(deps, submission.submittedFileIds) &&
    (submission.acceptedInput?.confirm() ?? false);
  if (requestId === undefined) return true;
  if (!cleared) {
    deps.setCreationRecovery({
      key: deps.creationKey,
      requestId,
      accepted: true,
    });
    return false;
  }
  settleSessionCreation(deps.creationKey, requestId);
  deps.setComposerAttachments([], { persistDraft: false });
  return true;
}

/** Starts the new session at once and opens it, unless it is for a boss. */
async function startNewSessionNow(
  deps: SessionComposerProjectQueueDeps,
  submission: ProjectQueueSubmission,
  endCorrection: () => void,
): Promise<void> {
  const { currentAttachments, plan, prepared } = submission;
  const underBoss = submission.newSessionTarget?.underBoss;
  if (!underBoss && leftCreationView(deps, submission)) return;
  const started = await requestNewSession(deps, submission);
  const requestId = "requestId" in started ? started.requestId : undefined;
  if (underBoss) {
    submission.acceptedInput?.confirm();
    if (requestId) settleSessionCreation(deps.creationKey, requestId);
    revokeAttachmentPreviewUrls(currentAttachments);
    underBoss.onStarted(started.sessionId);
    return;
  }
  if (plan.canonicalCreation) {
    if (!settleAcceptedCreation(deps, submission, requestId)) return;
  } else deps.draftControlsRef.current?.confirmInputClear();
  revokeAttachmentPreviewUrls(currentAttachments);
  endCorrection();
  deps.clearQuoteAnchors();
  void deps.navigate(
    `${deps.basePath}/projects/${started.projectId}/sessions/${started.sessionId}`,
    {
      state: createSessionNavigationState({
        initialStatus:
          "processId" in started
            ? {
                owner: "self",
                processId: started.processId,
                permissionMode: started.permissionMode,
                appliedPermissionMode: started.appliedPermissionMode,
                modeVersion: started.modeVersion,
                recapAfterSeconds: started.recapAfterSeconds,
              }
            : undefined,
        initialTitle: prepared.outgoingText,
        initialModel: plan.newSessionModel,
        initialProvider: plan.newSessionProvider,
      }),
    },
  );
}

function projectQueueItem(
  deps: SessionComposerProjectQueueDeps,
  submission: ProjectQueueSubmission,
  uploadedAttachments: UploadedFile[],
  stagedAttachments: ProjectQueueStagedAttachments | undefined,
): Parameters<typeof api.createProjectQueueItem>[1] {
  const { plan, prepared, targetType, yaCommand } = submission;
  const { sessionId } = deps;
  return {
    target:
      targetType === "new-session"
        ? {
            type: "new-session",
            ...newSessionOptions(deps, submission),
            title: prepared.outgoingText,
          }
        : {
            type: "existing-session",
            sessionId,
            ...deps.getResumeSettings(prepared.thinking),
            showThinking: submission.showThinking,
            provider: deps.effectiveProvider,
            executor: deps.session?.executor,
          },
    message: {
      text: prepared.outgoingText,
      mode:
        targetType === "new-session"
          ? deps.permissionMode
          : deps.getResumeSettings(prepared.thinking).mode,
      ...(yaCommand ? { yaCommand } : {}),
      ...(uploadedAttachments.length > 0
        ? { attachments: uploadedAttachments }
        : {}),
      ...(stagedAttachments ? { stagedAttachments } : {}),
      metadata: {
        ...plan.metadata,
        deliveryIntent: "deferred",
        clientTimestamp: submission.clientTimestamp,
      },
    },
    createdFrom: {
      sessionId,
      client: "toolbar",
    },
  };
}

async function enqueueSubmission(
  deps: SessionComposerProjectQueueDeps,
  submission: ProjectQueueSubmission,
  endCorrection: () => void,
): Promise<void> {
  const { sessionId } = deps;
  const { currentAttachments, plan, prepared, targetType } = submission;
  const { queueProjectId } = plan;
  let uploadedAttachments: UploadedFile[];
  let stagedAttachments: ProjectQueueStagedAttachments | undefined;
  if (targetType === "new-session") {
    const splitAttachments =
      splitComposerAttachmentsForSubmission(currentAttachments);
    uploadedAttachments = splitAttachments.uploadedFiles;
    stagedAttachments = splitAttachments.draftState ?? undefined;
  } else {
    uploadedAttachments =
      await deps.materializeComposerAttachments(currentAttachments);
  }
  logSessionUiTrace("composer-project-queue-start", {
    sessionId,
    projectId: queueProjectId,
    targetType,
    permissionMode: deps.permissionMode,
    thinking: submission.thinking,
    slashCommand: prepared.slashCommand ?? null,
    textLength: prepared.outgoingText.length,
    attachmentCount: currentAttachments.length,
    clientTimestamp: submission.clientTimestamp,
    serverOffsetMs: getEstimatedServerOffsetMs(),
  });
  const requestSentAtMs = Date.now();
  const response = await api.createProjectQueueItem(
    queueProjectId,
    projectQueueItem(deps, submission, uploadedAttachments, stagedAttachments),
  );
  deps.sourceSummary.reportProjectQueueCollectionSnapshot(response.queue);
  logSessionUiTrace("composer-project-queue-result", {
    sessionId,
    projectId: queueProjectId,
    targetType,
    uploadWaitMs: requestSentAtMs - submission.actionAtMs,
  });
  deps.draftControlsRef.current?.confirmInputClear();
  revokeAttachmentPreviewUrls(currentAttachments);
  endCorrection();
  deps.clearQuoteAnchors();
  deps.showToast(
    projectQueueQueuedMessage({
      targetType,
      queueProjectId,
      projectId: deps.projectId,
      projectName: submission.newSessionTarget?.projectName,
      t: deps.t,
    }),
    "success",
  );
}

/** Gives the draft back, or offers recovery of a creation still in doubt. */
function reportSubmissionFailure(
  deps: SessionComposerProjectQueueDeps,
  submission: ProjectQueueSubmission,
  err: unknown,
): void {
  const { creationKey, draftControlsRef, t } = deps;
  console.error("Failed to queue Project Queue message:", err);
  if (err instanceof ComposerAttachmentUploadError)
    submission.currentAttachments = err.attachments;
  const errorMsg = err instanceof Error ? err.message : String(err);
  logSessionUiTrace("composer-project-queue-error", {
    sessionId: deps.sessionId,
    projectId: deps.projectId,
    targetType: submission.targetType,
    message: errorMsg,
  });
  const underBoss = !!submission.newSessionTarget?.underBoss;
  if (underBoss) returnBossStart(deps, submission);
  if (submission.plan.canonicalCreation) {
    const left = leftCreationView(deps, submission);
    if (left && !underBoss) return;
    const pending = pendingSessionCreation(creationKey);
    if (pending && !left)
      deps.setCreationRecovery({
        key: creationKey,
        requestId: pending.requestId,
      });
    if (!underBoss && !draftControlsRef.current?.getDraft())
      draftControlsRef.current?.restoreFromStorage();
  } else {
    draftControlsRef.current?.restoreFromStorage();
    deps.setComposerAttachments(submission.currentAttachments, {
      persistDraft: false,
    });
  }
  deps.showToast(
    submission.newSessionTarget?.delivery === "now"
      ? `${t("newSessionStartError")}: ${errorMsg}`
      : t("projectQueueSubmitFailed", { message: errorMsg }),
    "error",
  );
}

/**
 * The composer's Project Queue path: queue the draft to this session or a new
 * one, or start that new session now.
 */
export function createSessionComposerProjectQueue(
  deps: SessionComposerProjectQueueDeps,
  {
    prepareComposerSubmission,
    endCorrection,
  }: {
    prepareComposerSubmission: (
      text: string,
    ) => PreparedComposerSubmission | null;
    endCorrection: () => void;
  },
) {
  return async (
    text: string,
    targetType: ProjectQueueTargetType,
    metadata?: MessageSubmissionMetadata,
    newSessionTarget?: ChosenNewSessionQueueTarget,
  ) => {
    const submission = beginProjectQueueSubmission(
      deps,
      prepareComposerSubmission,
      text,
      targetType,
      metadata,
      newSessionTarget,
    );
    if (!submission) return;
    if (submission.newSessionTarget?.underBoss) {
      endCorrection();
      deps.clearQuoteAnchors();
    }
    try {
      if (!(await collectSubmissionAttachments(deps, submission))) return;
      if (submission.plan.startsNow) {
        await startNewSessionNow(deps, submission, endCorrection);
      } else {
        await enqueueSubmission(deps, submission, endCorrection);
      }
    } catch (err) {
      reportSubmissionFailure(deps, submission, err);
    }
  };
}
