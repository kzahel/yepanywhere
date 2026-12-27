import { FileDropZone } from "./FileDropZone";
import { DraftSyncNotice } from "./DraftSyncNotice";
import { useRendezCompose } from "../hooks/useRendezCompose";
import { useComposerSpeechHandlers } from "../hooks/useComposerSpeechHandlers";
import { useComposerSpeechState } from "../hooks/useComposerSpeechState";
import { useComposerVoiceRef } from "../hooks/useComposerVoiceRef";
import type { ProjectAppTarget } from "../api/projectApp";
import { ComposerRecents } from "./ComposerRecents";
import { AudioMemoPanel } from "./AudioMemoPanel";
import { PromptHistoryRail } from "./PromptHistoryRail";
import { rememberComposerPrompt } from "../lib/composerHistory";
import { Button } from "./ui/Button";
import {
  SERVER_CAPABILITIES,
  serverHasCapability,
  DEFAULT_PROJECT_QUEUE_CTRL_ENTER_ENABLED,
  type ProviderName,
  type ThinkingOption,
} from "@yep-anywhere/shared";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router-dom";
import actionStyles from "./ComposerActions.module.css";
import styles from "./NewSessionForm.module.css";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { useToastContext } from "../contexts/ToastContext";
import { useBrowserXaiSttApiKey } from "../hooks/useBrowserXaiSttApiKey";
import { useDraftPersistence } from "../hooks/useDraftPersistence";
import { useBackgroundSessionCreation } from "../hooks/useBackgroundSessionCreation";
import { useProjectFileCompletion } from "../hooks/useProjectFileCompletion";
import { ProjectFileCompletionMenu } from "./ProjectFileCompletionMenu";
import { createNewSessionDraftKey } from "../hooks/useDrafts";
import { useModelSettings } from "../hooks/useModelSettings";
import {
  useNewProjectPanel,
  useNewProjectTarget,
} from "../hooks/useNewProjectPanel";
import { useNewSessionAudioMemo } from "../hooks/useNewSessionAudioMemo";
import {
  useNewSessionLaunchSeed,
  useNewSessionPrefill,
  useNewSessionTextareaAdoption,
} from "../hooks/useNewSessionComposerSeed";
import { useNewSessionFileIntake } from "../hooks/useNewSessionFileIntake";
import { useNewSessionFullPane } from "../hooks/useNewSessionFullPane";
import { useNewSessionOptions } from "../hooks/useNewSessionOptions";
import { useNewSessionProjectChooser } from "../hooks/useNewSessionProjectChooser";
import { useNewSessionProjectQueueItems } from "../hooks/useNewSessionProjectQueueItems";
import { useNewSessionProjectResolver } from "../hooks/useNewSessionProjectResolver";
import { useNewSessionProjectSearch } from "../hooks/useNewSessionProjectSearch";
import {
  useNewSessionSpeechDelivery,
  useNewSessionSpeechDispatch,
} from "../hooks/useNewSessionSpeechDelivery";
import { useNewSessionSpeechMethod } from "../hooks/useNewSessionSpeechMethod";
import {
  type NewSessionAcceptedCreation,
  type NewSessionLaunch,
  queueNewSessionForProject,
  startNewSession,
} from "../lib/newSessionStart";
import { handleNewSessionComposerKeyDown } from "../lib/newSessionComposerKeys";
import {
  canQueueNewSession,
  canStartNewSession,
  newSessionManualSpeechPrefix,
  newSessionQueueTitleKey,
} from "../lib/newSessionDeliveryControls";
import { getNewSessionLaunchControls } from "../lib/newSessionLaunchControls";
import { getNewSessionProjectState } from "../lib/newSessionProjectState";
import { NewProjectSection } from "./NewProjectSection";
import {
  NewSessionAttachControl,
  NewSessionPendingFiles,
} from "./NewSessionAttachments";
import { NewSessionCreationRecovery } from "./NewSessionCreationRecovery";
import { NewSessionDeliveryActions } from "./NewSessionDeliveryActions";
import { NewSessionOptionsPanel } from "./NewSessionOptionsPanel";
import { NewSessionProjectChooser } from "./NewSessionProjectChooser";
import { NewSessionSpeechControl } from "./NewSessionSpeechControl";
import { NewSessionTemplateProjectSlot } from "./NewSessionTemplateProjectSlot";
import { useAttachmentUploadQuality } from "../hooks/useAttachmentUploadQuality";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useSpeechSourceRuntime } from "../hooks/useSpeechSourceRuntime";
import { useSessionToolbarPresence } from "../hooks/useSessionToolbarPresence";
import { useI18n } from "../i18n";
import { launchLockFor, type LaunchLock } from "../lib/limitedLaunchLock";
import { useComposerDraftAttachments } from "../hooks/useComposerDraftAttachments";
import { useClientSummarySourceKey } from "../lib/clientSummaryStore";
import type { SpeechTranscriptionContext } from "../lib/speechProviders/SpeechProvider";
import {
  getSpeechInterimPreview,
  textBeforeSpeechCursor,
} from "../lib/speechRecognition";
import { handleVoiceInputShortcutKeyDown } from "../lib/voiceInputShortcut";
import { createClientSpeechTurnId } from "../lib/speechTargets";
import { useVersion } from "../hooks/useVersion";
import { useSpeechCaptureSettings } from "../hooks/useSpeechCaptureSettings";
import { useRecentSpeechAttribution } from "../hooks/useRecentSpeechAttribution";
import { useActingPrincipal } from "../hooks/useActingPrincipal";
import type { PermissionMode, Project } from "../types";
import { FullPaneComposerToggle } from "./FullPaneComposerToggle";
import { NewSessionProjectQueue } from "./NewSessionProjectQueue";
import { SpeechDraftField } from "./SpeechDraftField";
import type { VoiceInputButtonRef } from "./VoiceInputButton";

export interface NewSessionFormProps {
  /** Keep this project selected while retaining all launch options. */
  fixedProject?: boolean;
  projectApp?: ProjectAppTarget;
  onVoiceControl?: (control: VoiceInputButtonRef | null) => void;
  projectId?: string;
  selectedProject?: Project | null;
  projects?: Project[];
  recentProjectIds?: string[];
  projectsLoading?: boolean;
  /** Display snapshots may be shown, but cannot authorize Start or Queue. */
  unconfirmedProjectIds?: readonly string[];
  onProjectChange?: (projectId: string | null) => void;
  /** Whether to focus the textarea on mount (default: true) */
  autoFocus?: boolean;
  /** Number of rows for the textarea (default: 6) */
  rows?: number;
  /** Placeholder text for the textarea */
  placeholder?: string;
  /** Compact mode: no header, no mode selector (default: false) */
  compact?: boolean;
  /** Seed the provider selection (e.g. "clear" from an existing session). */
  preferredProvider?: ProviderName;
  /** Seed the model selection; applied when preferredProvider matches. */
  preferredModel?: string;
  /** Seed thinking and effort from an existing session. */
  preferredThinking?: ThinkingOption;
  /** Seed approval behavior from an existing session. */
  preferredPermissionMode?: PermissionMode;
  /** One PWA image-share batch claimed by the owning route. */
  incomingShareFiles?: readonly File[];
  /**
   * The route's `prefillToken`. The form reads the token from the address
   * itself; a change here makes an already-mounted form read it again.
   */
  prefillToken?: string | null;
  /**
   * Reuse the New Session composer and launch controls for a specialized
   * session start such as handoff.
   */
  launch?: NewSessionLaunch;
}

export function NewSessionForm({
  fixedProject: fixedProjectProp = false,
  projectApp,
  onVoiceControl,
  projectId,
  selectedProject,
  projects = [],
  recentProjectIds = [],
  projectsLoading = false,
  unconfirmedProjectIds = [],
  onProjectChange,
  autoFocus = true,
  rows = 6,
  placeholder,
  compact = false,
  preferredProvider,
  preferredModel,
  preferredThinking,
  preferredPermissionMode,
  prefillToken: routedPrefillToken,
  incomingShareFiles,
  launch,
}: NewSessionFormProps) {
  const { t } = useI18n();
  const newProjectPanel = useNewProjectPanel();
  const { templateChoices, templateProjectBusy } = newProjectPanel;
  const navigate = useNavigate();
  const basePath = useRemoteBasePath();
  const speechSource = useSpeechSourceRuntime();
  const clientSummarySourceKey = useClientSummarySourceKey();
  const creationViewOwner = useRef({
    active: true,
    sourceKey: clientSummarySourceKey,
    accountKey: null as string | null,
  });
  creationViewOwner.current.sourceKey = clientSummarySourceKey;
  useEffect(() => {
    creationViewOwner.current.active = true;
    return () => {
      creationViewOwner.current.active = false;
    };
  }, []);
  const sourceRuntime = useCurrentSourceRuntime();
  const sourceSummary = sourceRuntime.summary;
  const sourceTransport = sourceRuntime.transport;
  const newSessionDraftKey = useMemo(
    () => launch?.draftKey ?? createNewSessionDraftKey(clientSummarySourceKey),
    [clientSummarySourceKey, launch?.draftKey],
  );
  const [message, setMessage, draftControls] =
    useDraftPersistence(newSessionDraftKey);
  const draftControlsRef = useRef(draftControls);
  draftControlsRef.current = draftControls;
  const [isStarting, setIsStarting] = useState(false);
  const [acceptingText, setAcceptingText] = useState(false);
  const [acceptedCreation, setAcceptedCreation] =
    useState<NewSessionAcceptedCreation | null>(null);
  const [attachmentQuality] = useAttachmentUploadQuality();
  const { visibility: toolbarVisibility } = useSessionToolbarPresence();
  const {
    speechState,
    interimTranscript,
    setInterimTranscript,
    speechPending,
    speechTransactionHasTextRef,
    speechTurnIdRef,
    speechInsertionRangeRef,
    activeSpeechTargetIdRef,
    pendingTextareaSelectionRef,
    clearPendingSpeechFinal,
    noteSpeechDraftEdit,
    restorePendingTextareaSelection,
  } = useComposerSpeechState();
  const { asrAttributionMs, speechMessagePrefix } = useSpeechCaptureSettings();
  const {
    active: speechAttributionActive,
    noteSpeech: noteSpeechAttribution,
    isRecent: isRecentSpeechAttribution,
    consume: consumeSpeechAttribution,
  } = useRecentSpeechAttribution(asrAttributionMs);
  const projectSearch = useNewSessionProjectSearch({
    projectId,
    selectedProject,
    projects,
    recentProjectIds,
  });
  const { projectInput, normalizedProjectInput } = projectSearch;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const voiceButtonRef = useRef<VoiceInputButtonRef>(null);
  const sharedVoiceRef = useComposerVoiceRef(voiceButtonRef, onVoiceControl);
  const newSessionSpeechDelivery = useNewSessionSpeechDelivery({
    draftControls,
    speechState,
    voiceButtonRef,
  });
  const {
    pendingSpeechDeliveryRef,
    pendingSpeechDeliverySettledRef,
    deferSpeechDelivery,
  } = newSessionSpeechDelivery;

  // Thinking toggle state
  const modelSettings = useModelSettings();
  const {
    effortLevel: legacyEffortLevel,
    thinkingMode: legacyThinkingMode,
    showThinking,
    setShowThinking,
  } = modelSettings;

  // Server version for voiceBackends advertisement
  const {
    version: versionInfo,
    loading: versionLoading,
    error: versionError,
  } = useVersion();
  const {
    attachments,
    attachmentsRef,
    uploadProgress,
    pendingUploadsRef,
    setComposerAttachments,
    uploadFiles,
    cancelUpload,
    removeAttachment,
  } = useComposerDraftAttachments({
    draftControlsRef,
    draftKey: newSessionDraftKey,
    hydrationEnabled: true,
    sourceTransport,
    versionInfo,
    versionFailed: Boolean(versionError),
  });
  const pendingFileCount = attachments.length + uploadProgress.length;
  // What this principal's account settles rather than offers. A limited user's
  // locked fields and forced sandbox are enforced at the launch route; the
  // form reads them so it stops presenting a choice that would be refused.
  // See topics/limited-users.md § Delivery v1.
  const { principal, resolved: principalResolved } = useActingPrincipal();
  const { backgroundSessionCreation } = useBackgroundSessionCreation();
  creationViewOwner.current.accountKey = principal.username;
  const historyScope = principalResolved
    ? JSON.stringify([clientSummarySourceKey, principal.username])
    : null;
  const [recentUploadsOpen, setRecentUploadsOpen] = useState(false);
  const attachGesture = useRef({ y: 0, swiped: false });
  const launchLock = useMemo<LaunchLock>(
    () => launchLockFor(principal),
    [principal],
  );
  useRendezCompose(
    sourceTransport,
    selectedProject?.id === projectId ? projectId : undefined,
    principalResolved &&
      !launchLock.limited &&
      !launch &&
      !isStarting &&
      serverHasCapability(versionInfo, SERVER_CAPABILITIES.rendezCompose),
  );
  const newSessionOptions = useNewSessionOptions({
    clientSummarySourceKey,
    launch,
    launchLock,
    preferredProvider,
    preferredModel,
    preferredThinking,
    preferredPermissionMode,
    versionInfo,
    versionLoading,
    legacyEffortLevel,
    legacyThinkingMode,
    t,
  });
  const {
    displayDefaultsPending,
    effectiveEffortLevel,
    effectivePermissionMode,
    effectiveSandboxLevel,
    effectiveSandboxNetworkFirewall,
    effectiveServiceTier,
    effectiveThinkingMode,
    hasSelectedProviderModel,
    helperSideModel,
    machineControlEligible,
    machineControlQueueBlocked,
    machineControlSelected,
    recapAfterSeconds,
    refetchSettings,
    routedModel,
    routerAccountId,
    routerClaudeAiConnectors,
    routerPolicy,
    routerSelection,
    routerThinking,
    selectedEffortLevel,
    selectedModel,
    selectedPromptSuggestionMode,
    selectedProvider,
    selectedProviderInfo,
    selectedRecapMode,
    selectedServiceTier,
    selectedThinkingMode,
    settingsError,
    settingsLoading,
    showThinkingControls,
    supportsInstalledMachineControl,
    supportsSessionSandboxing,
  } = newSessionOptions;

  const projectQueueCtrlEnterEnabled =
    versionInfo?.clientDefaults?.projectQueueCtrlEnterEnabled ??
    DEFAULT_PROJECT_QUEUE_CTRL_ENTER_ENABLED;
  const { hasBrowserXaiSttApiKey } = useBrowserXaiSttApiKey();

  // Toast for error messages
  const { showToast } = useToastContext();
  const {
    allowAttachments,
    allowProjectQueue,
    canCreateInBackground,
    composerMuted,
    fixedProject,
    newProjectAvailable,
    providerSlotFilled,
    showModelPicker,
    showProviderPicker,
  } = getNewSessionLaunchControls({
    backgroundSessionCreation,
    fixedProjectProp,
    launch,
    launchLock,
    showThinkingControls,
    versionInfo,
  });

  useNewSessionLaunchSeed({
    launch,
    message,
    setMessage,
    pendingTextareaSelectionRef,
  });

  const {
    addPendingFiles,
    handleFileSelect,
    handlePaste,
    resolvePendingAttachmentsForSession,
  } = useNewSessionFileIntake({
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
  });
  const resolvedPlaceholder = placeholder ?? t("newSessionPlaceholder");
  const newProjectTarget = useNewProjectTarget({
    panel: newProjectPanel,
    search: projectSearch,
    available: newProjectAvailable,
    principal,
    projects,
    versionInfo,
  });
  const { creatingTemplateProject, newProjectPanelShown, startActionKey } =
    newProjectTarget;
  const projectState = getNewSessionProjectState({
    exactProjectMatch: projectSearch.exactProjectMatch,
    selectedProject,
    unconfirmedProjectIds,
    newProjectPanelShown,
    normalizedProjectInput,
    projectId,
    principal,
    principalResolved,
    launchLock,
    versionInfo,
  });
  const { canCreateDetached, projectPending, projectQueueTargetProjectId } =
    projectState;
  const fileCompletion = useProjectFileCompletion({
    projectId: projectQueueTargetProjectId,
    text: message,
    textarea: textareaRef,
    setText: setMessage,
    disabled: isStarting || composerMuted || !!interimTranscript,
  });
  const { projectQueues, selectedProjectQueueItems, showProjectQueueAction } =
    useNewSessionProjectQueueItems(projectState);
  // Until the first capability read settles, the form cannot tell a current
  // server from an older one: it would pick the retired legacy creation route
  // and skip a saved router preference. Starting waits for it like the project.
  const serverCapabilitiesPending = versionInfo === null && versionLoading;
  const projectChooser = useNewSessionProjectChooser({
    projectId,
    selectedProject,
    onProjectChange,
    search: projectSearch,
    panel: newProjectPanel,
  });
  const speechMethod = useNewSessionSpeechMethod({
    hasBrowserXaiSttApiKey,
    modelSettings,
    speechSource,
    versionInfo,
  });

  const attachComposerTextarea = useNewSessionTextareaAdoption({
    autoFocus,
    launch,
    newSessionDraftKey,
    setMessage,
    textareaRef,
  });

  useLayoutEffect(() => {
    restorePendingTextareaSelection(message, textareaRef.current);
  }, [message]);

  const {
    fullPane,
    fullPaneWide,
    fullPaneBaseWidth,
    mainStackRef,
    toggleFullPane,
  } = useNewSessionFullPane({
    canExpand: !compact && !composerMuted,
    message,
    textareaRef,
  });

  useNewSessionPrefill({
    clientSummarySourceKey,
    setMessage,
    routedPrefillToken,
    pendingTextareaSelectionRef,
  });

  const resolveProjectIdForSubmission = useNewSessionProjectResolver({
    currentProjectSelection: projectState.currentProjectSelection,
    lastSyncedProjectIdRef: projectChooser.lastSyncedProjectIdRef,
    onProjectChange,
    panel: newProjectPanel,
    projects,
    search: projectSearch,
    showToast,
    t,
    target: newProjectTarget,
  });

  const handleStartSession = useCallback(
    (
      messageOverride?: unknown,
      speechTriggered = false,
      propagateFailure = false,
      background = false,
    ) =>
      startNewSession(
        {
          attachmentsRef,
          basePath,
          canCreateDetached,
          canCreateInBackground,
          clientSummarySourceKey,
          composerMuted,
          consumeSpeechAttribution,
          creatingTemplateProject,
          creationViewOwner,
          deferSpeechDelivery,
          displayDefaultsPending,
          draftControls,
          effectiveEffortLevel,
          effectivePermissionMode,
          effectiveSandboxLevel,
          effectiveSandboxNetworkFirewall,
          effectiveServiceTier,
          effectiveThinkingMode,
          hasSelectedProviderModel,
          helperSideModel,
          historyScope,
          isRecentSpeechAttribution,
          isStarting,
          launch,
          launchLock,
          machineControlEligible,
          machineControlSelected,
          navigate,
          newSessionDraftKey,
          pendingUploadsRef,
          principal: { username: principal.username },
          principalResolved,
          projectApp,
          projectInput,
          projectPending,
          recapAfterSeconds,
          resolvePendingAttachmentsForSession,
          resolveProjectIdForSubmission,
          routedModel,
          routerAccountId,
          routerClaudeAiConnectors,
          routerPolicy,
          routerSelection,
          routerThinking,
          selectedModel,
          selectedPromptSuggestionMode,
          selectedProvider,
          selectedProviderInfo,
          selectedRecapMode,
          serverCapabilitiesPending,
          setAcceptedCreation,
          setAcceptingText,
          setInterimTranscript,
          setComposerAttachments,
          setIsStarting,
          showToast,
          sourceTransport,
          speechMessagePrefix,
          supportsInstalledMachineControl,
          supportsSessionSandboxing,
          t,
          templateProjectBusy,
          textareaRef,
          versionInfo,
        },
        messageOverride,
        speechTriggered,
        propagateFailure,
        background,
      ),
    [
      basePath,
      canCreateInBackground,
      newSessionDraftKey,
      principal.username,
      principalResolved,
      sourceTransport,
      draftControls,
      routerSelection,
      routedModel,
      routerAccountId,
      routerPolicy,
      routerClaudeAiConnectors,
      routerThinking,
      clientSummarySourceKey,
      supportsInstalledMachineControl,
      machineControlSelected,
      machineControlEligible,
      creatingTemplateProject,
      templateProjectBusy,
      historyScope,
      effectiveEffortLevel,
      effectivePermissionMode,
      effectiveServiceTier,
      effectiveThinkingMode,
      helperSideModel,
      hasSelectedProviderModel,
      canCreateDetached,
      displayDefaultsPending,
      isStarting,
      launch,
      launchLock,
      composerMuted,
      consumeSpeechAttribution,
      deferSpeechDelivery,
      isRecentSpeechAttribution,
      navigate,
      projectInput,
      projectApp,
      projectPending,
      serverCapabilitiesPending,
      recapAfterSeconds,
      effectiveSandboxLevel,
      effectiveSandboxNetworkFirewall,
      resolvePendingAttachmentsForSession,
      resolveProjectIdForSubmission,
      selectedModel,
      selectedPromptSuggestionMode,
      selectedProvider,
      selectedProviderInfo,
      selectedRecapMode,
      setComposerAttachments,
      showToast,
      speechMessagePrefix,
      supportsSessionSandboxing,
      t,
      versionInfo,
    ],
  );

  const handleQueueProjectSession = (messageOverride?: unknown) =>
    queueNewSessionForProject(
      {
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
      },
      messageOverride,
    );

  const hasTextOrSpeech = Boolean(
    message.trim() || speechPending !== null || interimTranscript,
  );
  const canStart = canStartNewSession({
    composerMuted,
    hasTextOrSpeech,
    launchPending: launch?.startPending === true,
    options: newSessionOptions,
    pendingFileCount,
    project: projectState,
    serverCapabilitiesPending,
  });
  const canQueueProjectSession = canQueueNewSession({
    allowProjectQueue,
    hasTextOrSpeech,
    options: newSessionOptions,
    project: projectState,
    showProjectQueueAction,
    uploadsInFlight: uploadProgress.length,
    versionInfo,
  });
  const showProjectQueueButton =
    toolbarVisibility.projectQueue && showProjectQueueAction;

  const handleKeyDown = (e: KeyboardEvent) =>
    handleNewSessionComposerKeyDown(e, {
      canCreateInBackground,
      canQueueWithShortcut:
        projectQueueCtrlEnterEnabled &&
        showProjectQueueButton &&
        canQueueProjectSession,
      completeFileOnKeyDown: fileCompletion.onKeyDown,
      fullPane,
      handleCancelTranscription: speechHandlers.handleCancelTranscription,
      handleQueueProjectSession,
      handleStartSession,
      speechPending,
      toggleFullPane,
      voiceButtonRef,
    });

  // Voice input handlers
  const {
    maybeRunPendingSpeechDelivery,
    handleSmartTurnSend,
    dropPendingSpeechDelivery,
  } = useNewSessionSpeechDispatch({
    delivery: newSessionSpeechDelivery,
    attachmentsRef,
    pendingUploadsRef,
    composerMuted,
    handleQueueProjectSession,
    handleStartSession,
    isStarting,
    speechState,
    voiceButtonRef,
  });
  const speechHandlers = useComposerSpeechHandlers({
    speechState,
    draftControls,
    textareaRef,
    voiceButtonRef,
    pendingSpeechDeliveryRef,
    pendingSpeechDeliverySettledRef,
    noteSpeechAttribution,
    maybeRunPendingSpeechDelivery,
    abandonPendingDelivery: dropPendingSpeechDelivery,
    onSmartTurnSend: handleSmartTurnSend,
  });
  const { clearSpeechSelectionTarget, handleSpeechSelectionTarget } =
    speechHandlers;
  // Select, pointer-up and key-up are manual caret moves, as in the session
  // composer (plan 178 D1, D10).
  const handleManualSpeechSelection = useCallback(
    () => handleSpeechSelectionTarget(true),
    [handleSpeechSelectionTarget],
  );

  useEffect(() => clearPendingSpeechFinal, []);

  const handleSpeechSelectionClick = useCallback(() => {
    window.setTimeout(() => handleSpeechSelectionTarget(true), 0);
  }, [handleSpeechSelectionTarget]);

  const handleComposerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      handleVoiceInputShortcutKeyDown(event, () => {
        const voice = voiceButtonRef.current;
        if (voice?.isAvailable) voice.toggle();
      });
    },
    [],
  );

  const manualDeliverySpeechPrefix = newSessionManualSpeechPrefix({
    asrAttributionMs,
    deliveryPending: pendingSpeechDeliveryRef.current !== null,
    interimTranscript,
    speechAttributionActive,
    speechMessagePrefix,
    speechPending: speechPending !== null,
    transactionHasText: speechTransactionHasTextRef.current,
  });
  // Only mutable provisional speech uses the textarea mirror. Capture and
  // post-capture status live with the mic so the real draft and caret stay
  // untouched while transcription is pending.
  const { interimDisplayTranscript, interimInsertion } =
    getSpeechInterimPreview(
      message,
      interimTranscript,
      speechInsertionRangeRef.current,
    );

  const getTranscriptionContext =
    useCallback((): SpeechTranscriptionContext => {
      const draft = draftControls.getDraft();
      if (!speechTurnIdRef.current) {
        speechTurnIdRef.current = createClientSpeechTurnId();
      }
      return {
        projectId,
        draftKey: newSessionDraftKey,
        clientTurnId: speechTurnIdRef.current,
        speechTargetId: activeSpeechTargetIdRef.current ?? undefined,
        textBeforeCursor: textBeforeSpeechCursor(
          draft,
          speechInsertionRangeRef.current,
          textareaRef.current,
        ),
      };
    }, [draftControls, projectId, newSessionDraftKey]);
  const { audioMemoOpen, setAudioMemoOpen, cancelAudioMemo, commitAudioMemo } =
    useNewSessionAudioMemo({
      addPendingFiles,
      attachmentsRef,
      cancelUpload,
      draftControls,
      handleStartSession,
      removeAttachment,
      t,
    });
  const canRecordMemo = !composerMuted && !speechPending;
  // Shared input area with toolbar (textarea + attach/voice on left, send on right)
  const inputArea = audioMemoOpen ? (
    <AudioMemoPanel
      projectId={projectId}
      commitLabel={t("composerMemoStart")}
      onCancel={cancelAudioMemo}
      onCommit={commitAudioMemo}
    />
  ) : (
    <>
      <DraftSyncNotice draftKey={newSessionDraftKey} />
      <ComposerRecents
        newSession
        onMemo={
          allowAttachments && canRecordMemo
            ? () => setAudioMemoOpen(true)
            : undefined
        }
        disabled={isStarting}
        scope={historyScope}
        onFiles={addPendingFiles}
        uploadsOpen={recentUploadsOpen}
        onUploadsClose={() => setRecentUploadsOpen(false)}
        onBrowse={() => fileInputRef.current?.click()}
      />
      <PromptHistoryRail
        scope={historyScope}
        textareaRef={textareaRef}
        onChange={setMessage}
      >
        <SpeechDraftField
          interimDisplayTranscript={interimDisplayTranscript}
          interimInsertion={interimInsertion}
          interimTranscript={interimTranscript}
        >
          <textarea
            data-draft-key={newSessionDraftKey}
            ref={attachComposerTextarea}
            data-composer-input
            value={message}
            onChange={(e) => {
              const nextMessage = fileCompletion.normalizeInput(e.target.value);
              noteSpeechDraftEdit(message, nextMessage);
              handleSpeechSelectionTarget(true, nextMessage);
              setMessage(nextMessage);
            }}
            onKeyDown={handleKeyDown}
            onFocus={fileCompletion.onFocus}
            onBlur={fileCompletion.onBlur}
            onSelect={() => {
              handleManualSpeechSelection();
              fileCompletion.onSelect();
            }}
            onPointerUp={handleManualSpeechSelection}
            onClick={handleSpeechSelectionClick}
            onKeyUp={handleManualSpeechSelection}
            onCut={clearSpeechSelectionTarget}
            onCopy={clearSpeechSelectionTarget}
            onPaste={(event) => {
              clearSpeechSelectionTarget();
              if (allowAttachments) {
                handlePaste(event);
              }
            }}
            placeholder={resolvedPlaceholder}
            disabled={isStarting && !acceptingText}
            // Read-only rather than disabled: the draft stays selectable and
            // scrollable so it can still be read, just not sent.
            readOnly={composerMuted}
            rows={composerMuted ? Math.min(rows, 3) : rows}
            className={styles.newSessionFormTextarea}
            data-new-session-form-textarea
          />
        </SpeechDraftField>
        <ProjectFileCompletionMenu completion={fileCompletion} />
        <div
          className={styles.newSessionFormToolbar}
          data-new-session-form-toolbar
        >
          <div
            className={styles.newSessionFormToolbarLeft}
            data-new-session-form-toolbar-left
          >
            {allowAttachments && (
              <NewSessionAttachControl
                attachGestureRef={attachGesture}
                canRecordMemo={canRecordMemo}
                fileInputRef={fileInputRef}
                isStarting={isStarting}
                onFileSelect={handleFileSelect}
                onOpenMemo={() => setAudioMemoOpen(true)}
                onOpenRecentUploads={() => setRecentUploadsOpen(true)}
              />
            )}
            <NewSessionSpeechControl
              getTranscriptionContext={getTranscriptionContext}
              handlers={speechHandlers}
              isStarting={isStarting}
              method={speechMethod}
              sharedVoiceRef={sharedVoiceRef}
              voiceButtonRef={voiceButtonRef}
            />
            {!compact && !composerMuted && (
              <FullPaneComposerToggle
                expanded={fullPane}
                className={`${actionStyles.toolbarButton} ${styles.fullPaneToggle}`}
                onToggle={() => {
                  toggleFullPane();
                  textareaRef.current?.focus();
                }}
              />
            )}
          </div>
          <NewSessionDeliveryActions
            canStart={canStart}
            canQueueProjectSession={canQueueProjectSession}
            compact={compact}
            fullPane={fullPane}
            handleQueueProjectSession={handleQueueProjectSession}
            handleStartSession={handleStartSession}
            isStarting={isStarting}
            manualDeliverySpeechPrefix={manualDeliverySpeechPrefix}
            projectQueueNewSessionTitle={t(
              newSessionQueueTitleKey({
                machineControlQueueBlocked,
                projectQueueCtrlEnterEnabled,
                projectQueueTargetProjectId,
                uploadsInFlight: uploadProgress.length,
              }),
            )}
            showProjectQueue={showProjectQueueButton}
            showShortcutsHelp={
              canCreateInBackground && toolbarVisibility.shortcutsHelp
            }
            startLabel={launch?.startLabel ?? t(startActionKey)}
            templateBlocksDelivery={
              creatingTemplateProject || templateProjectBusy
            }
          />
        </div>
        {pendingFileCount > 0 && (
          <NewSessionPendingFiles
            attachments={attachments}
            cancelUpload={cancelUpload}
            isStarting={isStarting}
            removeAttachment={removeAttachment}
            uploadProgress={uploadProgress}
          />
        )}
      </PromptHistoryRail>
    </>
  );

  const creationRecovery = (
    <NewSessionCreationRecovery
      acceptedCreation={acceptedCreation}
      attachmentsRef={attachmentsRef}
      basePath={basePath}
      clientSummarySourceKey={clientSummarySourceKey}
      creationViewOwner={creationViewOwner}
      draftControls={draftControls}
      isStarting={isStarting}
      navigate={navigate}
      newSessionDraftKey={newSessionDraftKey}
      pendingUploadsRef={pendingUploadsRef}
      sourceTransport={sourceTransport}
      textareaRef={textareaRef}
      username={principal.username}
    />
  );

  const displayDefaultsError =
    displayDefaultsPending && settingsError ? (
      <div role="alert" className={styles.catalogStatus}>
        <span>{t("newSessionDefaultsUnavailable")}</span>
        <Button
          variant="ghost"
          size="small"
          className={styles.catalogAction}
          onClick={() => void refetchSettings()}
          disabled={settingsLoading}
        >
          {t("newSessionDefaultsRetry")}
        </Button>
      </div>
    ) : null;

  // Compact mode: just the input area, no header or mode selector
  if (compact) {
    return (
      <FileDropZone
        data-new-session-form
        enabled={allowAttachments && !composerMuted && !isStarting}
        onFiles={addPendingFiles}
        ownerKey={`${clientSummarySourceKey}:${principal.username}:${newSessionDraftKey}`}
        newSession
        className={`${styles.newSessionForm} ${styles.newSessionFormCompact}`}
        onKeyDownCapture={handleComposerKeyDown}
      >
        {creationRecovery}
        {displayDefaultsError}
        {inputArea}
      </FileDropZone>
    );
  }

  // Full mode: form with header, input area, and mode selector
  return (
    <FileDropZone
      data-new-session-form
      enabled={allowAttachments && !composerMuted && !isStarting}
      onFiles={addPendingFiles}
      ownerKey={`${clientSummarySourceKey}:${principal.username}:${newSessionDraftKey}`}
      newSession
      className={`${styles.newSessionForm} ${styles.newSessionContainer}${fullPane ? ` ${styles.fullPane}` : ""}${fullPaneWide ? ` ${styles.fullPaneWide}` : ""}`}
      data-composer-full-pane={fullPane ? "true" : undefined}
      onKeyDownCapture={handleComposerKeyDown}
      style={
        fullPane && !fullPaneWide && fullPaneBaseWidth
          ? { width: `${fullPaneBaseWidth}px`, maxWidth: "100%" }
          : undefined
      }
    >
      {/* A launch is introduced by its own surface — the handoff dialog has a
          title — so the new-session prompt would only contradict it. */}
      {!launch && (
        <div className={styles.newSessionHeader}>
          <p className={styles.newSessionSubtitle}>
            {t("newSessionHeaderSubtitle")}
          </p>
        </div>
      )}

      {creationRecovery}
      {displayDefaultsError}

      <div
        className={`${styles.newSessionTopLayout} ${styles.optionLayout}${fixedProject ? ` ${styles.optionLayoutWithoutProject}` : ""}${providerSlotFilled ? "" : ` ${styles.optionLayoutWithoutProvider}`}`}
        data-new-session-top-layout
      >
        <div ref={mainStackRef} className={styles.newSessionMainStack}>
          <div
            className={`${styles.newSessionInputArea}${composerMuted ? ` ${styles.mutedComposer}` : ""}`}
            data-composer-shell="true"
          >
            {inputArea}
          </div>
        </div>
        {!fixedProject && (
          <aside
            className={`${styles.newSessionProjectSlot} ${styles.projectControlsSlot}`}
            data-new-session-project-slot
          >
            <NewSessionProjectChooser
              chooser={projectChooser}
              project={projectState}
              search={projectSearch}
              panel={newProjectPanel}
              target={newProjectTarget}
              projectsLoading={projectsLoading}
              isStarting={isStarting}
              newProjectAvailable={newProjectAvailable}
            />
            {!launch && projectQueueTargetProjectId && (
              <NewSessionProjectQueue
                items={selectedProjectQueueItems}
                loading={projectQueues.loading}
                error={projectQueues.error}
                onOpenItem={(itemId) =>
                  navigate(
                    `${basePath}/projects?queueItem=${encodeURIComponent(itemId)}`,
                  )
                }
              />
            )}
          </aside>
        )}
        {newProjectPanelShown && (
          <NewProjectSection
            panel={newProjectPanel}
            target={newProjectTarget}
            isStarting={isStarting}
            entryRef={projectChooser.newProjectEntryRef}
          />
        )}
        {templateChoices?.enabled && newProjectAvailable && (
          <NewSessionTemplateProjectSlot
            attachments={attachments}
            clientSummarySourceKey={clientSummarySourceKey}
            message={message}
            onStarted={(createdProjectId, sessionId) => {
              if (historyScope)
                void rememberComposerPrompt(historyScope, message).catch(
                  (cause) =>
                    showToast(
                      t("composerHistorySaveError", { error: String(cause) }),
                      "error",
                    ),
                );
              draftControls.clearDraft();
              void navigate(
                `${basePath}/projects/${createdProjectId}/sessions/${sessionId}`,
              );
            }}
            options={newSessionOptions}
            panel={newProjectPanel}
            projects={projects}
            target={newProjectTarget}
            templates={templateChoices.templates}
            uploadsInFlight={uploadProgress.length}
            versionInfo={versionInfo}
          />
        )}
        <NewSessionOptionsPanel
          options={newSessionOptions}
          providerSlotFilled={providerSlotFilled}
          showProviderPicker={showProviderPicker}
          showModelPicker={showModelPicker}
          launchLock={launchLock}
          isStarting={isStarting}
          isProjectChooserExpanded={projectChooser.isProjectChooserExpanded}
          showThinking={showThinking}
          setShowThinking={setShowThinking}
          clientSummarySourceKey={clientSummarySourceKey}
          versionInfo={versionInfo}
        />
      </div>
    </FileDropZone>
  );
}
