import type { Dispatch, RefObject, SetStateAction } from "react";
import type { NavigateFunction } from "react-router-dom";
import type { SessionCreationReceipt } from "@yep-anywhere/shared";
import {
  createLegacySession,
  supportsSessionCreation,
} from "./legacySessionCreation";
import {
  acceptSessionCreation,
  settleSessionCreation,
} from "./sessionCreation";
import type { useComposerSpeechState } from "../hooks/useComposerSpeechState";
import type { ProjectAppTarget } from "../api/projectApp";
import { rememberComposerPrompt } from "./composerHistory";
import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import { type UploadedFile, type VersionInfo, api } from "../api/client";
import type { SessionOptions } from "../api/sessionApiTypes";
import type { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import type { useToastContext } from "../contexts/ToastContext";
import type { useDraftPersistence } from "../hooks/useDraftPersistence";
import { getShowThinkingSetting } from "../hooks/useModelSettings";
import type { useNewSessionOptions } from "../hooks/useNewSessionOptions";
import {
  buildNewSessionStartOptions,
  buildProjectQueueNewSessionTarget,
  newSessionStartErrorMessage,
  type NewSessionStartPlan,
  planNewSessionProjectQueue,
  planNewSessionStart,
  projectQueueRefusalBeforeDefer,
} from "./newSessionStartDecisions";
import type { useI18n } from "../i18n";
import { getUiCreationProvenance } from "./sessionCreationProvenance";
import { ensureActingPrincipal } from "./actingPrincipalQuery";
import { asClientSummarySourceKey } from "./clientSummarySourceKey";
import { ensureClientQuery } from "./clientQueryController";
import {
  applyVersionSnapshot,
  getVersionSnapshot,
  VERSION_QUERY_KEY,
} from "./versionQuery";
import { launchLockFor, type LaunchLock } from "./limitedLaunchLock";
import type { SetComposerAttachments } from "../hooks/useComposerDraftAttachments";
import {
  type ComposerAttachment,
  isComposerStagedAttachment,
  sameAttachmentIds,
  toPersistedStagedAttachmentRef,
} from "./sessionComposerAttachments";
import {
  resolvePromptSuggestionMode,
  resolveRecapMode,
  toThinkingOption,
} from "./newSessionOptions";
import { normalizeProjectInput } from "./newSessionProjects";
import { logSessionUiTrace } from "./diagnostics/uiTrace";
import {
  getEstimatedServerOffsetMs,
  getServerClockTimestamp,
} from "./serverClock";
import { createSessionNavigationState } from "./sessionNavigationState";
import { resolveDeliverySpeechPrefix } from "./speechMessagePrefix";
import type { useVersion } from "../hooks/useVersion";
import type { useSpeechCaptureSettings } from "../hooks/useSpeechCaptureSettings";
import type { useRecentSpeechAttribution } from "../hooks/useRecentSpeechAttribution";

export type PendingNewSessionSpeechDeliveryIntent =
  | "start"
  | "background"
  | "project-queue";

/** A launch (fork, handoff) the New Session form performs instead of a start. */
export interface NewSessionLaunch {
  draftKey: string;
  initialMessage: string;
  fixedProject?: boolean;
  allowAttachments?: boolean;
  allowProjectQueue?: boolean;
  /**
   * How the seeded message is offered. `editable` is an ordinary draft.
   * `muted` shows it dimmed, compact, and read-only: the launch composes
   * its own first turn — a fork copies the real transcript — so the draft
   * is context for the choice rather than something being sent.
   */
  composer?: "editable" | "muted";
  /** Start-control wording, for a launch whose verb is not "start session". */
  startLabel?: string;
  startingLabel?: string;
  /**
   * Hold the start while the launch still learns what it would do. The
   * composer stays editable, and nothing typed in it is lost.
   */
  startPending?: boolean;
  /**
   * Withhold the provider and model pickers. A fork continues an existing
   * provider transcript, so changing either would not be a fork; offering
   * the choice would only invite a request the server refuses.
   */
  fixedProviderModel?: boolean;
  submit: (request: {
    message: string;
    options: SessionOptions;
    clientTimestamp: number;
  }) => Promise<void>;
}

/** A creation the server accepted while the form showed something newer. */
export type NewSessionAcceptedCreation = SessionCreationReceipt & {
  sourceKey: string;
  accountKey: string | null;
  background: boolean;
};

type NewSessionOptions = ReturnType<typeof useNewSessionOptions>;

/** The form's attachments as a start or a queue reads them. */
interface NewSessionAttachmentDeps {
  attachmentsRef: { readonly current: ComposerAttachment[] };
  pendingUploadsRef: {
    readonly current: Map<string, Promise<ComposerAttachment | null>>;
  };
  setComposerAttachments: SetComposerAttachments;
}
type RecentSpeechAttribution = ReturnType<typeof useRecentSpeechAttribution>;

/** The form values a start reads, under the names it reads them by. */
export interface NewSessionStartDeps extends NewSessionAttachmentDeps {
  basePath: string;
  canCreateDetached: boolean;
  canCreateInBackground: boolean;
  clientSummarySourceKey: string;
  composerMuted: boolean;
  consumeSpeechAttribution: RecentSpeechAttribution["consume"];
  creatingTemplateProject: boolean;
  creationViewOwner: {
    readonly current: {
      active: boolean;
      sourceKey: string;
      accountKey: string | null;
    };
  };
  deferSpeechDelivery: (
    intent: PendingNewSessionSpeechDeliveryIntent,
  ) => boolean;
  displayDefaultsPending: NewSessionOptions["displayDefaultsPending"];
  draftControls: ReturnType<typeof useDraftPersistence>[2];
  effectiveEffortLevel: NewSessionOptions["effectiveEffortLevel"];
  effectivePermissionMode: NewSessionOptions["effectivePermissionMode"];
  effectiveSandboxLevel: NewSessionOptions["effectiveSandboxLevel"];
  effectiveSandboxNetworkFirewall: NewSessionOptions["effectiveSandboxNetworkFirewall"];
  effectiveServiceTier: NewSessionOptions["effectiveServiceTier"];
  effectiveThinkingMode: NewSessionOptions["effectiveThinkingMode"];
  hasSelectedProviderModel: NewSessionOptions["hasSelectedProviderModel"];
  helperSideModel: NewSessionOptions["helperSideModel"];
  historyScope: string | null;
  isRecentSpeechAttribution: RecentSpeechAttribution["isRecent"];
  isStarting: boolean;
  launch: NewSessionLaunch | undefined;
  launchLock: LaunchLock;
  machineControlEligible: NewSessionOptions["machineControlEligible"];
  machineControlSelected: NewSessionOptions["machineControlSelected"];
  navigate: NavigateFunction;
  newSessionDraftKey: string;
  principal: { username: string | null };
  principalResolved: boolean;
  projectApp: ProjectAppTarget | undefined;
  projectInput: string;
  projectPending: boolean;
  recapAfterSeconds: NewSessionOptions["recapAfterSeconds"];
  resolvePendingAttachmentsForSession: (
    activeProjectId: string,
    sessionId: string,
  ) => Promise<UploadedFile[]>;
  resolveProjectIdForSubmission: (
    trimmedProjectInput: string,
    ownsSubmission?: () => boolean,
  ) => Promise<string | null>;
  routedModel: NewSessionOptions["routedModel"];
  routerAccountId: NewSessionOptions["routerAccountId"];
  routerClaudeAiConnectors: NewSessionOptions["routerClaudeAiConnectors"];
  routerPolicy: NewSessionOptions["routerPolicy"];
  routerSelection: NewSessionOptions["routerSelection"];
  routerThinking: NewSessionOptions["routerThinking"];
  selectedModel: NewSessionOptions["selectedModel"];
  selectedPromptSuggestionMode: NewSessionOptions["selectedPromptSuggestionMode"];
  selectedProvider: NewSessionOptions["selectedProvider"];
  selectedProviderInfo: NewSessionOptions["selectedProviderInfo"];
  selectedRecapMode: NewSessionOptions["selectedRecapMode"];
  serverCapabilitiesPending: boolean;
  setAcceptedCreation: Dispatch<
    SetStateAction<NewSessionAcceptedCreation | null>
  >;
  setAcceptingText: Dispatch<SetStateAction<boolean>>;
  setInterimTranscript: ReturnType<
    typeof useComposerSpeechState
  >["setInterimTranscript"];
  setIsStarting: Dispatch<SetStateAction<boolean>>;
  showToast: ReturnType<typeof useToastContext>["showToast"];
  sourceTransport: ReturnType<typeof useCurrentSourceRuntime>["transport"];
  speechMessagePrefix: ReturnType<
    typeof useSpeechCaptureSettings
  >["speechMessagePrefix"];
  supportsInstalledMachineControl: NewSessionOptions["supportsInstalledMachineControl"];
  supportsSessionSandboxing: NewSessionOptions["supportsSessionSandboxing"];
  t: ReturnType<typeof useI18n>["t"];
  templateProjectBusy: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  versionInfo: ReturnType<typeof useVersion>["version"];
}

/** The form values Project Queue reads, under the names it reads them by. */
export interface NewSessionQueueDeps extends NewSessionAttachmentDeps {
  clientSummarySourceKey: string;
  consumeSpeechAttribution: RecentSpeechAttribution["consume"];
  creatingTemplateProject: boolean;
  creationViewOwner: {
    readonly current: {
      active: boolean;
      sourceKey: string;
      accountKey: string | null;
    };
  };
  deferSpeechDelivery: (
    intent: PendingNewSessionSpeechDeliveryIntent,
  ) => boolean;
  displayDefaultsPending: NewSessionOptions["displayDefaultsPending"];
  draftControls: ReturnType<typeof useDraftPersistence>[2];
  effectivePermissionMode: NewSessionOptions["effectivePermissionMode"];
  effectiveSandboxLevel: NewSessionOptions["effectiveSandboxLevel"];
  effectiveSandboxNetworkFirewall: NewSessionOptions["effectiveSandboxNetworkFirewall"];
  hasSelectedProviderModel: NewSessionOptions["hasSelectedProviderModel"];
  isRecentSpeechAttribution: RecentSpeechAttribution["isRecent"];
  isStarting: boolean;
  launchLock: LaunchLock;
  machineControlQueueBlocked: NewSessionOptions["machineControlQueueBlocked"];
  principal: { username: string | null };
  projectInput: string;
  projectPending: boolean;
  resolveProjectIdForSubmission: (
    trimmedProjectInput: string,
    ownsSubmission?: () => boolean,
  ) => Promise<string | null>;
  effectiveServiceTier: NewSessionOptions["effectiveServiceTier"];
  routedModel: NewSessionOptions["routedModel"];
  routerAccountId: NewSessionOptions["routerAccountId"];
  routerClaudeAiConnectors: NewSessionOptions["routerClaudeAiConnectors"];
  routerPolicy: NewSessionOptions["routerPolicy"];
  routerSelection: NewSessionOptions["routerSelection"];
  routerThinking: NewSessionOptions["routerThinking"];
  selectedEffortLevel: NewSessionOptions["selectedEffortLevel"];
  selectedModel: NewSessionOptions["selectedModel"];
  selectedProvider: NewSessionOptions["selectedProvider"];
  selectedProviderInfo: NewSessionOptions["selectedProviderInfo"];
  selectedServiceTier: NewSessionOptions["selectedServiceTier"];
  selectedThinkingMode: NewSessionOptions["selectedThinkingMode"];
  setAcceptingText: Dispatch<SetStateAction<boolean>>;
  setInterimTranscript: ReturnType<
    typeof useComposerSpeechState
  >["setInterimTranscript"];
  setIsStarting: Dispatch<SetStateAction<boolean>>;
  showToast: ReturnType<typeof useToastContext>["showToast"];
  sourceSummary: ReturnType<typeof useCurrentSourceRuntime>["summary"];
  speechMessagePrefix: ReturnType<
    typeof useSpeechCaptureSettings
  >["speechMessagePrefix"];
  supportsSessionSandboxing: NewSessionOptions["supportsSessionSandboxing"];
  t: ReturnType<typeof useI18n>["t"];
  templateProjectBusy: boolean;
  versionInfo: ReturnType<typeof useVersion>["version"];
}

/** The form's start action, bound to the values of one render. */
export type NewSessionStartHandler = (
  messageOverride?: unknown,
  speechTriggered?: boolean,
  propagateFailure?: boolean,
  background?: boolean,
) => ReturnType<typeof startNewSession>;

type DraftCapture = ReturnType<
  NonNullable<NewSessionStartDeps["draftControls"]["captureSubmission"]>
>;

/** Who a start acts as, and on which server; both may resolve on submit. */
interface StartAccount {
  version: NewSessionStartDeps["versionInfo"];
  username: string | null;
  principalResolved: boolean;
  launchLock: LaunchLock;
  canCreateDetached: boolean;
}

/** The submitted draft, with the files and capture a creation carries. */
interface StartSubmission {
  text: string;
  metadata: Extract<NewSessionStartPlan, { kind: "proceed" }>["metadata"];
  hasCommand: boolean;
  clientTimestamp: number;
  files: ComposerAttachment[];
  uploads: Promise<ComposerAttachment | null>[];
  fileCount: number;
  stagedRefs: ReturnType<typeof toPersistedStagedAttachmentRef>[];
  captured: DraftCapture | undefined;
  capturedAttachmentState: string;
}

function supportsRoutedLaunch(
  version: NewSessionStartDeps["versionInfo"],
  provider: NewSessionOptions["selectedProvider"],
): boolean {
  return (
    serverHasCapability(version, SERVER_CAPABILITIES.agentAuthRouter.name) &&
    (provider !== "antigravity" ||
      serverHasCapability(
        version,
        SERVER_CAPABILITIES.agentAuthRouterAntigravity.name,
      ))
  );
}

function ownsSource(deps: NewSessionStartDeps): boolean {
  const owner = deps.creationViewOwner.current;
  return owner.active && owner.sourceKey === deps.clientSummarySourceKey;
}

function ownsForm(deps: NewSessionStartDeps, account: StartAccount): boolean {
  const { accountKey } = deps.creationViewOwner.current;
  return (
    ownsSource(deps) &&
    (accountKey === account.username ||
      (!deps.principalResolved && accountKey === deps.principal.username))
  );
}

function stagedRefsOf(files: readonly ComposerAttachment[]) {
  return files
    .filter(isComposerStagedAttachment)
    .map(toPersistedStagedAttachmentRef);
}

function formHoldsFiles(
  { attachmentsRef, pendingUploadsRef }: NewSessionAttachmentDeps,
  files: readonly ComposerAttachment[],
): boolean {
  return (
    pendingUploadsRef.current.size === 0 &&
    sameAttachmentIds(attachmentsRef.current, files)
  );
}

function attachmentStateOf(deps: NewSessionStartDeps): string {
  return JSON.stringify(deps.draftControls.getAttachmentState());
}

/** Whether the server saves this start before anything runs. */
function startsDurably(
  deps: NewSessionStartDeps,
  account: StartAccount,
  submission: Pick<
    StartSubmission,
    "text" | "hasCommand" | "fileCount" | "stagedRefs"
  >,
): boolean {
  return (
    !deps.launch &&
    account.principalResolved &&
    supportsSessionCreation(account.version, {
      provider: deps.selectedProvider,
      limited: account.launchLock.limited,
      sandbox: deps.effectiveSandboxLevel,
      machineControl: deps.machineControlSelected,
      command: submission.hasCommand,
      fileCount: submission.fileCount,
      stagedCount: submission.stagedRefs.length,
    }) &&
    (Boolean(submission.text.trim()) || submission.fileCount > 0)
  );
}

/**
 * If version or principal failed to load while the connection was down,
 * resolve them on demand so a submit right after reconnect succeeds without
 * falling through to the retired legacy creation adapter. Returns false when
 * the form moved to another source meanwhile.
 */
async function resolveStartAccount(
  deps: NewSessionStartDeps,
  account: StartAccount,
): Promise<boolean> {
  const { sourceTransport } = deps;
  const sourceKey = asClientSummarySourceKey(deps.clientSummarySourceKey);
  if (!account.version) {
    await ensureClientQuery<VersionInfo>({
      sourceKey,
      key: VERSION_QUERY_KEY,
      fetcher: () => sourceTransport.fetch<VersionInfo>("/version"),
      applySnapshot: applyVersionSnapshot,
    });
    if (!ownsSource(deps)) return false;
    account.version = getVersionSnapshot(sourceKey).version;
  }
  if (!account.principalResolved) {
    const resolvedPrincipal = await ensureActingPrincipal(
      sourceKey,
      sourceTransport,
    );
    if (!ownsSource(deps)) return false;
    account.username = resolvedPrincipal.username;
    account.principalResolved = true;
    account.launchLock = launchLockFor(resolvedPrincipal);
    account.canCreateDetached =
      !account.launchLock.limited ||
      (resolvedPrincipal.grants?.allowNoProjectSessions === true &&
        serverHasCapability(
          account.version,
          SERVER_CAPABILITIES.limitedUserNoProjectSessions.name,
        ));
  }
  return true;
}

/** Builds the session's launch options, and traces the submit with them. */
function buildStartOptions(
  deps: NewSessionStartDeps,
  account: StartAccount,
  submission: StartSubmission,
  projectId: string | null,
) {
  const {
    effectivePermissionMode,
    effectiveSandboxLevel,
    effectiveSandboxNetworkFirewall,
    effectiveThinkingMode,
    helperSideModel,
    recapAfterSeconds,
    selectedModel,
    selectedProvider,
    selectedProviderInfo,
    supportsSessionSandboxing,
  } = deps;
  // Get model and thinking settings. Antigravity has no disabled thinking
  // mode; "off" only means thinking controls are hidden for this model/server
  // (e.g. saved legacy effort-suffixed ID or fixed-effort model), so omit it.
  const thinking =
    selectedProvider === "antigravity" && effectiveThinkingMode === "off"
      ? undefined
      : toThinkingOption(effectiveThinkingMode, deps.effectiveEffortLevel);
  const recapMode = resolveRecapMode(
    selectedProviderInfo,
    deps.selectedRecapMode,
  );
  const promptSuggestionMode = resolvePromptSuggestionMode(
    selectedProviderInfo,
    deps.selectedPromptSuggestionMode,
  );
  // Display preference for thinking rows; sent for compatibility while the
  // server requests provider summaries independently.
  const showThinking = getShowThinkingSetting();
  const sessionOptions = buildNewSessionStartOptions({
    creationProvenance: getUiCreationProvenance(account.version),
    supportsInstalledMachineControl: deps.supportsInstalledMachineControl,
    machineControlSelected: deps.machineControlSelected,
    machineControlEligible: deps.machineControlEligible,
    mode: effectivePermissionMode,
    routed: deps.routerSelection,
    routedModel: deps.routedModel,
    selectedModel,
    routerCapable: supportsRoutedLaunch(account.version, selectedProvider),
    routerAccountId: deps.routerAccountId,
    routerPolicy: deps.routerPolicy,
    routerClaudeAiConnectors: deps.routerClaudeAiConnectors,
    routerThinking: deps.routerThinking,
    thinking,
    showThinking,
    effectiveServiceTier: deps.effectiveServiceTier,
    selectedProvider,
    supportsSessionSandboxing,
    effectiveSandboxLevel,
    effectiveSandboxNetworkFirewall,
    recapMode,
    recapAfterSeconds,
    promptSuggestionMode,
    helperSideModel,
    launchLock: account.launchLock,
  });
  logSessionUiTrace("new-session-submit", {
    projectId,
    detached: !projectId,
    mode: effectivePermissionMode,
    model: selectedModel ?? null,
    thinking,
    provider: selectedProvider ?? null,
    sandboxLevel: supportsSessionSandboxing ? effectiveSandboxLevel : null,
    sandboxNetworkFirewall: supportsSessionSandboxing
      ? effectiveSandboxNetworkFirewall
      : null,
    recapMode,
    recapAfterSeconds,
    promptSuggestionMode,
    helperSideModel,
    textLength: submission.text.length,
    pendingFileCount: submission.fileCount,
    clientTimestamp: submission.clientTimestamp,
    serverOffsetMs: getEstimatedServerOffsetMs(),
  });
  return sessionOptions;
}

/**
 * Waits for files still uploading and adds them to the submission. Returns
 * false when the form left meanwhile and the start should stop quietly.
 */
async function awaitSubmissionUploads(
  deps: NewSessionStartDeps,
  account: StartAccount,
  submission: StartSubmission,
): Promise<boolean> {
  const { draftControls } = deps;
  const uploaded = await Promise.all(submission.uploads);
  if (uploaded.some((file) => !file)) {
    // A source change cancels the form's uploads; that start stops
    // quietly, as at the ownership check after this.
    if (!ownsForm(deps, account)) return false;
    throw new Error(deps.t("sessionDraftAttachmentsUnavailable"));
  }
  submission.files = [
    ...submission.files,
    ...(uploaded as ComposerAttachment[]),
  ];
  submission.stagedRefs = stagedRefsOf(submission.files);
  if (
    draftControls.getDraft() === submission.captured?.text &&
    formHoldsFiles(deps, submission.files)
  ) {
    submission.captured = draftControls.captureSubmission?.();
    submission.capturedAttachmentState = attachmentStateOf(deps);
  }
  return true;
}

/**
 * Clears the form after the server saved the creation. Returns whether it
 * did; a form that shows something newer keeps it.
 */
function settleAcceptedStart(
  deps: NewSessionStartDeps,
  submission: StartSubmission,
  storageKey: string,
  requestId: string,
): boolean {
  const { draftControls } = deps;
  const { captured } = submission;
  const unchangedFiles = formHoldsFiles(deps, submission.files);
  const cleared = unchangedFiles ? (captured?.confirm() ?? false) : false;
  if (cleared)
    deps.setComposerAttachments([], {
      persistDraft: false,
      revokeRemovedPreviewUrls: true,
    });
  if (
    cleared ||
    !unchangedFiles ||
    (captured &&
      (draftControls.getDraft() !== captured.text ||
        attachmentStateOf(deps) !== submission.capturedAttachmentState))
  )
    settleSessionCreation(storageKey, requestId);
  return cleared;
}

/** Saves the creation on the server, then opens it or reports it accepted. */
async function startThroughAdmission(
  deps: NewSessionStartDeps,
  account: StartAccount,
  submission: StartSubmission,
  sessionOptions: SessionOptions,
  projectId: string | null,
  background: boolean,
): Promise<true | undefined> {
  const { clientSummarySourceKey, selectedProvider } = deps;
  const fullAdmission = serverHasCapability(
    account.version,
    SERVER_CAPABILITIES.sessionCreationAdmission.name,
  );
  if (
    fullAdmission &&
    submission.uploads.length > 0 &&
    !(await awaitSubmissionUploads(deps, account, submission))
  )
    return undefined;
  if (!ownsForm(deps, account)) return undefined;
  const storageKey = `ya-text-creation:${clientSummarySourceKey}:${account.username}:${deps.newSessionDraftKey}`;
  const receipt = await acceptSessionCreation(
    deps.sourceTransport,
    storageKey,
    projectId ?? undefined,
    submission.text,
    sessionOptions,
    submission.clientTimestamp,
    submission.metadata,
    submission.captured?.text,
    submission.stagedRefs.length ? submission.stagedRefs : undefined,
    submission.capturedAttachmentState,
    submission.files.map((file) => file.id),
  );
  if (!ownsForm(deps, account)) return true;
  const cleared = settleAcceptedStart(
    deps,
    submission,
    storageKey,
    receipt.requestId,
  );
  deps.setIsStarting(false);
  deps.setAcceptingText(false);
  if (background || !cleared) {
    deps.setAcceptedCreation({
      ...receipt,
      sourceKey: clientSummarySourceKey,
      accountKey: account.username,
      background,
    });
    if (background) deps.textareaRef.current?.focus();
    return true;
  }
  void deps.navigate(
    `${deps.basePath}/projects/${receipt.projectId}/sessions/${receipt.sessionId}`,
    {
      state: createSessionNavigationState({
        projectApp: deps.projectApp,
        initialTitle: submission.text,
        initialProvider: selectedProvider ?? undefined,
      }),
    },
  );
  return true;
}

/** Starts on a server without durable admission, then opens the session. */
async function startThroughLegacyCreation(
  deps: NewSessionStartDeps,
  account: StartAccount,
  submission: StartSubmission,
  sessionOptions: SessionOptions,
  projectId: string | null,
): Promise<true> {
  const started = await createLegacySession({
    version: account.version,
    api,
    projectId: projectId ?? undefined,
    message: submission.text,
    options: sessionOptions,
    clientTimestamp: submission.clientTimestamp,
    metadata: submission.metadata,
    materialize: submission.fileCount
      ? deps.resolvePendingAttachmentsForSession
      : undefined,
  });
  if (!started.projectId) {
    throw new Error("Missing project ID for new session");
  }

  // Clean up preview URLs
  deps.setComposerAttachments([], {
    persistDraft: false,
    revokeRemovedPreviewUrls: true,
  });

  deps.draftControls.clearDraft();
  // Pass initial status so SessionPage can connect SSE immediately
  // without waiting for getSession to complete
  // Also pass initial message as optimistic title (session name = first message)
  // Pass model/provider so ProviderBadge can render immediately
  void deps.navigate(
    `${deps.basePath}/projects/${started.projectId}/sessions/${started.sessionId}`,
    {
      state: createSessionNavigationState({
        projectApp: deps.projectApp,
        initialStatus: {
          owner: "self",
          processId: started.processId,
          permissionMode: started.permissionMode,
          appliedPermissionMode: started.appliedPermissionMode,
          modeVersion: started.modeVersion,
          recapAfterSeconds: deps.recapAfterSeconds,
        },
        initialTitle: submission.text,
        initialModel: deps.routerSelection
          ? deps.routedModel
          : deps.selectedModel || undefined,
        initialProvider: deps.selectedProvider ?? undefined,
      }),
    },
  );
  return true;
}

/** Hands the message to the launch the form performs instead of a start. */
async function submitLaunch(
  deps: NewSessionStartDeps,
  launch: NewSessionLaunch,
  submission: StartSubmission,
  sessionOptions: SessionOptions,
): Promise<void> {
  if (submission.fileCount > 0) {
    throw new Error("This session launch does not accept attachments");
  }
  await launch.submit({
    message: submission.text,
    options: sessionOptions,
    clientTimestamp: submission.clientTimestamp,
  });
  deps.draftControls.clearDraft();
  deps.setIsStarting(false);
}

/**
 * Starts a session from the New Session form: the body of the form's
 * `handleStartSession`. Returns true when a session was created or accepted,
 * as the audio memo path expects.
 */
export async function startNewSession(
  deps: NewSessionStartDeps,
  messageOverride?: unknown,
  speechTriggered = false,
  propagateFailure = false,
  background = false,
) {
  const {
    attachmentsRef,
    draftControls,
    historyScope,
    launch,
    pendingUploadsRef,
    routerSelection,
    selectedProvider,
    setAcceptingText,
    setIsStarting,
    showToast,
    t,
    versionInfo,
  } = deps;
  const override =
    typeof messageOverride === "string" ? messageOverride : undefined;
  if (background && !deps.canCreateInBackground) return;
  if (
    override === undefined &&
    deps.deferSpeechDelivery(background ? "background" : "start")
  ) {
    return;
  }

  const finalMessage = (override ?? draftControls.getDraft()).trimEnd();

  // Files still uploading count as files, so a start picks the path that
  // waits for them (docs/tactical/188, item 24).
  const files = attachmentsRef.current;
  const uploads = [...pendingUploadsRef.current.values()];
  const fileCount = files.length + uploads.length;
  const plan = planNewSessionStart({
    finalMessage,
    submissionFileCount: fileCount,
    speechPrefix: resolveDeliverySpeechPrefix({
      configuredPrefix: deps.speechMessagePrefix,
      speechTriggered,
      recentSpeech: deps.isRecentSpeechAttribution(),
    }),
    propagateFailure,
    routedSourceKey: routerSelection ? routerSelection.sourceKey : null,
    sourceKey: deps.clientSummarySourceKey,
    routerCapable: supportsRoutedLaunch(versionInfo, selectedProvider),
    launchLimited: deps.launchLock.limited,
    effectiveSandboxLevel: deps.effectiveSandboxLevel,
    hasLaunch: Boolean(launch),
    launchPending: launch?.startPending === true,
    composerMuted: deps.composerMuted,
    creatingTemplateProject: deps.creatingTemplateProject,
    templateProjectBusy: deps.templateProjectBusy,
    isStarting: deps.isStarting,
    displayDefaultsPending: deps.displayDefaultsPending,
    hasSelectedProviderModel: deps.hasSelectedProviderModel,
    projectPending: deps.projectPending,
    serverCapabilitiesPending: deps.serverCapabilitiesPending,
    selectedProvider,
  });
  if (plan.kind === "refuse") {
    showToast(t(plan.toastKey), "error");
    return;
  }
  if (plan.kind === "silent") {
    if (plan.throwCannotStart) {
      throw new Error(t("composerMemoCannotStart"));
    }
    return;
  }
  const trimmedProjectInput = normalizeProjectInput(deps.projectInput);
  const account: StartAccount = {
    version: versionInfo,
    username: deps.principal.username,
    principalResolved: deps.principalResolved,
    launchLock: deps.launchLock,
    canCreateDetached: deps.canCreateDetached,
  };
  const submission: StartSubmission = {
    text: plan.text,
    metadata: plan.metadata,
    hasCommand: plan.hasCommand,
    clientTimestamp: getServerClockTimestamp(Date.now()),
    files,
    uploads,
    fileCount,
    stagedRefs: stagedRefsOf(files),
    captured: undefined,
    capturedAttachmentState: attachmentStateOf(deps),
  };
  const durableAtSubmit = startsDurably(deps, account, submission);
  if (durableAtSubmit)
    submission.captured = draftControls.captureSubmission?.();
  setAcceptingText(durableAtSubmit);
  deps.setInterimTranscript("");
  deps.consumeSpeechAttribution();
  setIsStarting(true);
  if (historyScope)
    void rememberComposerPrompt(historyScope, finalMessage).catch((cause) =>
      showToast(
        t("composerHistorySaveError", { error: String(cause) }),
        "error",
      ),
    );

  try {
    if (
      !launch &&
      (!account.version || !account.principalResolved) &&
      !(await resolveStartAccount(deps, account))
    )
      return;
    const durable = startsDurably(deps, account, submission);
    if (durable) {
      if (!submission.captured) {
        submission.captured = draftControls.captureSubmission?.();
        submission.capturedAttachmentState = attachmentStateOf(deps);
      }
      setAcceptingText(true);
    }

    const projectId =
      await deps.resolveProjectIdForSubmission(trimmedProjectInput);
    if (!projectId && !account.canCreateDetached) {
      throw new Error("Choose a project to start a session.");
    }
    const sessionOptions = buildStartOptions(
      deps,
      account,
      submission,
      projectId,
    );

    if (launch) {
      await submitLaunch(deps, launch, submission, sessionOptions);
      return;
    }
    if (durable) {
      return await startThroughAdmission(
        deps,
        account,
        submission,
        sessionOptions,
        projectId,
        background,
      );
    }
    return await startThroughLegacyCreation(
      deps,
      account,
      submission,
      sessionOptions,
      projectId,
    );
  } catch (err) {
    console.error("Failed to start session:", err);
    if (submission.captured) submission.captured.cancel();
    else draftControls.restoreFromStorage();
    setIsStarting(false);
    setAcceptingText(false);

    // Show user-visible error message
    const errorMessage = newSessionStartErrorMessage(
      err,
      selectedProvider,
      deps.selectedProviderInfo?.displayName,
      t,
    );
    showToast(errorMessage, "error");
    if (propagateFailure) throw err;
  }
  return undefined;
}

/**
 * Queues the form's draft as a new session in the project's queue: the body
 * of the form's `handleQueueProjectSession`, moved unchanged.
 */
export async function queueNewSessionForProject(
  deps: NewSessionQueueDeps,
  messageOverride?: unknown,
) {
  const {
    clientSummarySourceKey,
    consumeSpeechAttribution,
    creatingTemplateProject,
    creationViewOwner,
    deferSpeechDelivery,
    displayDefaultsPending,
    draftControls,
    effectivePermissionMode,
    effectiveSandboxLevel,
    effectiveSandboxNetworkFirewall,
    effectiveServiceTier,
    hasSelectedProviderModel,
    isRecentSpeechAttribution,
    isStarting,
    launchLock,
    machineControlQueueBlocked,
    attachmentsRef,
    pendingUploadsRef,
    principal,
    projectInput,
    projectPending,
    resolveProjectIdForSubmission,
    routedModel,
    routerAccountId,
    routerClaudeAiConnectors,
    routerPolicy,
    routerSelection,
    routerThinking,
    selectedEffortLevel,
    selectedModel,
    selectedProvider,
    selectedProviderInfo,
    selectedServiceTier,
    selectedThinkingMode,
    setAcceptingText,
    setInterimTranscript,
    setIsStarting,
    setComposerAttachments,
    showToast,
    sourceSummary,
    speechMessagePrefix,
    supportsSessionSandboxing,
    t,
    templateProjectBusy,
    versionInfo,
  } = deps;
  const refusal = projectQueueRefusalBeforeDefer({
    routedSourceKey: routerSelection ? routerSelection.sourceKey : null,
    sourceKey: clientSummarySourceKey,
    routerCapable: supportsRoutedLaunch(versionInfo, selectedProvider),
    queueRouterCapable: serverHasCapability(
      versionInfo,
      SERVER_CAPABILITIES.projectQueueRouterSelection.name,
    ),
    launchLimited: launchLock.limited,
    effectiveSandboxLevel,
    machineControlQueueBlocked,
    creatingTemplateProject,
    templateProjectBusy,
  });
  if (refusal) {
    if (refusal.kind === "refuse") showToast(t(refusal.toastKey), "error");
    return;
  }
  const override =
    typeof messageOverride === "string" ? messageOverride : undefined;
  if (override === undefined && deferSpeechDelivery("project-queue")) {
    return;
  }

  const finalMessage = (override ?? draftControls.getDraft()).trimEnd();
  const trimmedProjectInput = normalizeProjectInput(projectInput);
  const submissionFiles = attachmentsRef.current;
  const stagedRefs = submissionFiles
    .filter(isComposerStagedAttachment)
    .map(toPersistedStagedAttachmentRef);
  const planned = planNewSessionProjectQueue({
    finalMessage,
    speechPrefix: resolveDeliverySpeechPrefix({
      configuredPrefix: speechMessagePrefix,
      speechTriggered: false,
      recentSpeech: isRecentSpeechAttribution(),
    }),
    submissionFileCount:
      submissionFiles.length + pendingUploadsRef.current.size,
    stagedFileCount: stagedRefs.length,
    isStarting,
    displayDefaultsPending,
    projectPending,
    hasSelectedProviderModel,
  });
  if (!planned) return;
  const trimmedMessage = planned.text;

  // Final speech can differ from the visible snapshot selected by the manual
  // Queue action. That newer draft was not submitted and must stay intact.
  const capturedSubmission =
    draftControls.getDraft().trimEnd() === finalMessage
      ? draftControls.captureSubmission?.()
      : undefined;
  const submittedFileIds = new Set(submissionFiles.map((file) => file.id));
  const stillOwnsForm = () =>
    creationViewOwner.current.active &&
    creationViewOwner.current.sourceKey === clientSummarySourceKey &&
    creationViewOwner.current.accountKey === principal.username;
  consumeSpeechAttribution();

  const actionAtMs = Date.now();
  const clientTimestamp = getServerClockTimestamp(actionAtMs);
  const submittedAt = new Date(clientTimestamp).toISOString();
  const firstStagedRef = stagedRefs[0];
  const stagedAttachments = firstStagedRef
    ? {
        batchId: firstStagedRef.batchId,
        refs: stagedRefs,
        updatedAt: new Date().toISOString(),
      }
    : undefined;

  setInterimTranscript("");
  setAcceptingText(true);
  setIsStarting(true);

  try {
    const resolvedProjectId = await resolveProjectIdForSubmission(
      trimmedProjectInput,
      stillOwnsForm,
    );
    if (!resolvedProjectId) {
      throw new Error(t("projectQueueNewSessionNeedsProject"));
    }

    const sessionMode = effectivePermissionMode;
    // A shown pool or account queues with the item; the router allocates
    // when it dispatches (topics/project-queue.md).
    const showThinking = getShowThinkingSetting();
    const { target, thinking } = buildProjectQueueNewSessionTarget({
      providerInfo: selectedProviderInfo,
      selectedProvider,
      selectedModel,
      selectedThinkingMode,
      selectedEffortLevel,
      selectedServiceTier,
      mode: sessionMode,
      showThinking,
      supportsSessionSandboxing,
      effectiveSandboxLevel,
      effectiveSandboxNetworkFirewall,
      launchLock,
      title: trimmedMessage,
      t,
      routed: routerSelection,
      routedModel,
      routerAccountId,
      routerPolicy,
      routerClaudeAiConnectors,
      routerThinking,
      routedServiceTier: effectiveServiceTier,
    });

    if (!stillOwnsForm()) return;
    const response = await api.createProjectQueueItem(resolvedProjectId, {
      target,
      message: {
        text: trimmedMessage,
        mode: sessionMode,
        ...(stagedAttachments ? { stagedAttachments } : {}),
        metadata: {
          deliveryIntent: "deferred",
          clientTimestamp,
          composition: {
            submittedAt,
            typingEndedAt: submittedAt,
          },
        },
      },
      createdFrom: {
        client: "new-session",
      },
    });
    if (!stillOwnsForm()) return;
    sourceSummary.reportProjectQueueCollectionSnapshot(response.queue);

    logSessionUiTrace("new-session-project-queued", {
      projectId: resolvedProjectId,
      mode: sessionMode,
      model: selectedModel ?? null,
      thinking,
      provider: selectedProvider ?? null,
      sandboxLevel: supportsSessionSandboxing ? effectiveSandboxLevel : null,
      sandboxNetworkFirewall: supportsSessionSandboxing
        ? effectiveSandboxNetworkFirewall
        : null,
      textLength: trimmedMessage.length,
      attachmentCount: stagedRefs.length,
      uploadWaitMs: Date.now() - actionAtMs,
    });
    if (capturedSubmission?.confirm())
      setComposerAttachments(
        (current) => current.filter((file) => !submittedFileIds.has(file.id)),
        { persistDraft: false, revokeRemovedPreviewUrls: true },
      );
    showToast(t("projectQueueNewSessionQueuedToast"), "success");
  } catch (err) {
    if (!stillOwnsForm()) return;
    console.error("Failed to queue project session:", err);
    capturedSubmission?.cancel();
    const errorMsg = err instanceof Error ? err.message : String(err);
    showToast(t("projectQueueSubmitFailed", { message: errorMsg }), "error");
  } finally {
    if (creationViewOwner.current.active) {
      setIsStarting(false);
      setAcceptingText(false);
    }
  }
}
