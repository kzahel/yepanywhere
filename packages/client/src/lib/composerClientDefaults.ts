import {
  type BusyComposerDefaultAction,
  type CollapsedComposerButtonPreference,
  DEFAULT_PROJECT_QUEUE_CTRL_ENTER_ENABLED,
  normalizePatientCompactPercent,
  PATIENT_TOPIC_SHIFT_CAPABILITY,
  serverHasCapability,
} from "@yep-anywhere/shared";
import type { useVersion } from "../hooks/useVersion";

/** The server's client defaults the message box follows. */
export function readComposerClientDefaults(
  version: ReturnType<typeof useVersion>["version"],
) {
  const defaults = version?.clientDefaults;
  const busyComposerDefaultAction: BusyComposerDefaultAction =
    defaults?.busyComposerDefaultAction ?? "steer";
  const collapsedComposerButton: CollapsedComposerButtonPreference =
    defaults?.collapsedComposerButton ?? "primary";
  return {
    busyComposerDefaultAction,
    collapsedComposerButton,
    // Patient queue intent is a global preference (Message Delivery settings):
    // when on, a queued message waits for verified-idle before delivery instead
    // of promoting at the next end of turn.
    patientQueueEnabled: defaults?.patientQueueDefault ?? false,
    // Patient items record their entry point and a compact-first threshold
    // only on servers that honor them; 100% (or unset) is Off.
    topicShiftSupported: serverHasCapability(
      version,
      PATIENT_TOPIC_SHIFT_CAPABILITY,
    ),
    patientQueueCompactPercent: normalizePatientCompactPercent(
      defaults?.patientQueueCompactAtPercent,
    ),
    topicShiftCompactPercent: normalizePatientCompactPercent(
      defaults?.topicShiftCompactAtPercent,
    ),
    projectQueueCtrlEnterEnabled:
      defaults?.projectQueueCtrlEnterEnabled ??
      DEFAULT_PROJECT_QUEUE_CTRL_ENTER_ENABLED,
    hasYaServerSpeechBackend: (version?.voiceBackends?.length ?? 0) > 0,
  };
}
