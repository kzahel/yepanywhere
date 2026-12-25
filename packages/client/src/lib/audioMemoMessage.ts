import type { UserMessageDeliveryIntent } from "@yep-anywhere/shared";
import type { useI18n } from "../i18n";
import type { ComposerActionKind } from "./composerDelivery";

/** The message an audio memo sends: the draft, then the memo's transcript. */
export function composeAudioMemoMessage(
  draft: string,
  transcript: string,
  t: ReturnType<typeof useI18n>["t"],
): string {
  const suffix = transcript.trim()
    ? `🎤 ${t("audioMemoTranscriptSuffix")}\n${transcript.trim()}`
    : "";
  return (
    [draft.trimEnd(), suffix].filter(Boolean).join("\n\n") ||
    `🎤 ${t("audioMemoTitle")}`
  );
}

/** An audio memo is delivered the way the box's main action would be. */
export function getAudioMemoDeliveryIntent(
  primaryActionKind: ComposerActionKind,
): UserMessageDeliveryIntent {
  return primaryActionKind === "steer"
    ? "steer"
    : primaryActionKind === "queue"
      ? "deferred"
      : "direct";
}
