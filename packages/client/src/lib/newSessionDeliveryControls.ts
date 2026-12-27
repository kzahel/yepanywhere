import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import type { VersionInfo } from "../api/client";
import type { useNewSessionOptions } from "../hooks/useNewSessionOptions";
import type { useI18n } from "../i18n";
import type { NewSessionProjectState } from "./newSessionProjectState";

type NewSessionOptions = ReturnType<typeof useNewSessionOptions>;

/** The draft, speech and option values that decide what may be pressed. */
interface NewSessionDeliveryInputs {
  options: Pick<
    NewSessionOptions,
    | "displayDefaultsPending"
    | "hasSelectedProviderModel"
    | "machineControlQueueBlocked"
    | "routerSelection"
  >;
  project: NewSessionProjectState;
  /** The draft has text, or speech is being captured or transcribed. */
  hasTextOrSpeech: boolean;
}

/** Whether Start has something to send and somewhere to send it. */
export function canStartNewSession({
  composerMuted,
  hasTextOrSpeech,
  launchPending,
  options: { displayDefaultsPending, hasSelectedProviderModel },
  pendingFileCount,
  project: { canCreateDetached, isDetachedProject, projectPending },
  serverCapabilitiesPending,
}: NewSessionDeliveryInputs & {
  composerMuted: boolean;
  launchPending: boolean;
  pendingFileCount: number;
  serverCapabilitiesPending: boolean;
}): boolean {
  return (
    (hasTextOrSpeech || pendingFileCount > 0 || composerMuted) &&
    !launchPending &&
    !displayDefaultsPending &&
    hasSelectedProviderModel &&
    !projectPending &&
    !serverCapabilitiesPending &&
    (!isDetachedProject || canCreateDetached)
  );
}

/** Whether Project Queue can take the draft as a new session. */
export function canQueueNewSession({
  allowProjectQueue,
  hasTextOrSpeech,
  options: {
    displayDefaultsPending,
    hasSelectedProviderModel,
    machineControlQueueBlocked,
    routerSelection,
  },
  project: { projectPending, projectQueueTargetProjectId },
  showProjectQueueAction,
  uploadsInFlight,
  versionInfo,
}: NewSessionDeliveryInputs & {
  allowProjectQueue: boolean;
  showProjectQueueAction: boolean;
  uploadsInFlight: number;
  versionInfo: VersionInfo | null;
}): boolean {
  return (
    allowProjectQueue &&
    !projectPending &&
    !displayDefaultsPending &&
    !machineControlQueueBlocked &&
    showProjectQueueAction &&
    hasTextOrSpeech &&
    uploadsInFlight === 0 &&
    Boolean(projectQueueTargetProjectId) &&
    // A pool the server cannot queue stays pressable so Queue says why.
    (hasSelectedProviderModel ||
      (Boolean(routerSelection) &&
        !serverHasCapability(
          versionInfo,
          SERVER_CAPABILITIES.projectQueueRouterSelection.name,
        )))
  );
}

/** What the Project Queue button does, or why it cannot. */
export function newSessionQueueTitleKey({
  machineControlQueueBlocked,
  projectQueueCtrlEnterEnabled,
  projectQueueTargetProjectId,
  uploadsInFlight,
}: {
  machineControlQueueBlocked: boolean;
  projectQueueCtrlEnterEnabled: boolean;
  projectQueueTargetProjectId: string | null;
  uploadsInFlight: number;
}): Parameters<ReturnType<typeof useI18n>["t"]>[0] {
  if (machineControlQueueBlocked) return "machineControlImmediateLaunchOnly";
  if (uploadsInFlight > 0) return "projectQueueNewSessionAttachmentsPreparing";
  if (!projectQueueTargetProjectId) return "projectQueueNewSessionNeedsProject";
  return projectQueueCtrlEnterEnabled
    ? "toolbarProjectQueueTooltipWithShortcut"
    : "toolbarProjectQueueTooltip";
}

/** The speech prefix a manual delivery would add to the draft now, if any. */
export function newSessionManualSpeechPrefix({
  asrAttributionMs,
  deliveryPending,
  interimTranscript,
  speechAttributionActive,
  speechMessagePrefix,
  speechPending,
  transactionHasText,
}: {
  asrAttributionMs: number;
  deliveryPending: boolean;
  interimTranscript: string;
  speechAttributionActive: boolean;
  speechMessagePrefix: string | null;
  speechPending: boolean;
  transactionHasText: boolean;
}): string | null {
  return speechMessagePrefix &&
    asrAttributionMs > 0 &&
    (speechAttributionActive ||
      ((speechPending || deliveryPending) &&
        (transactionHasText || interimTranscript.trim().length > 0)))
    ? speechMessagePrefix
    : null;
}
