import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import type { VersionInfo } from "../api/client";
import type { LaunchLock } from "./limitedLaunchLock";
import type { NewSessionLaunch } from "./newSessionStart";

/**
 * Which parts of the New Session form a launch, a fixed project or an account
 * lock leaves open to choose.
 */
export function getNewSessionLaunchControls({
  backgroundSessionCreation,
  fixedProjectProp,
  launch,
  launchLock,
  showThinkingControls,
  versionInfo,
}: {
  backgroundSessionCreation: boolean;
  fixedProjectProp: boolean;
  launch: NewSessionLaunch | undefined;
  launchLock: LaunchLock;
  showThinkingControls: boolean;
  versionInfo: VersionInfo | null;
}) {
  const allowAttachments = launch?.allowAttachments ?? true;
  const allowProjectQueue = launch?.allowProjectQueue ?? true;
  const fixedProject = launch?.fixedProject ?? fixedProjectProp;
  const composerMuted = launch?.composer === "muted";
  const canCreateInBackground =
    backgroundSessionCreation &&
    !launch &&
    !composerMuted &&
    serverHasCapability(
      versionInfo,
      SERVER_CAPABILITIES.sessionCreationAdmission.name,
    );
  const showProviderAndModel = !(launch?.fixedProviderModel ?? false);
  // A locked field is stated in the fixed-launch caption instead of offered.
  const showProviderPicker = showProviderAndModel && !launchLock.provider;
  const showModelPicker = showProviderAndModel && !launchLock.model;
  // Withholding every picker in this slot would otherwise leave its grid area
  // empty rather than giving the width back, so the layout drops the area.
  // The provider and model sections always render (each falls back to a
  // placeholder), and the effort slot renders unless thinking controls are
  // withheld and the effort is locked.
  const providerSlotFilled =
    launchLock.limited ||
    showProviderPicker ||
    showModelPicker ||
    showThinkingControls ||
    !launchLock.effort;
  return {
    allowAttachments,
    allowProjectQueue,
    canCreateInBackground,
    composerMuted,
    fixedProject,
    newProjectAvailable: !launch && !fixedProject,
    providerSlotFilled,
    showModelPicker,
    showProviderPicker,
  };
}
