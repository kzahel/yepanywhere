import type { ProviderWorkItem } from "@yep-anywhere/shared";
import type { TranslationFn } from "../i18n";
import { formatBriefAge } from "./sessionAge";
import { parseTimestampMs } from "./sessionQuietStatus";

/**
 * How long a running command prints nothing before its session says so.
 * Waits on a build or another agent are often silent for several minutes, so
 * this is twice the server's five-minute long-silence threshold.
 */
export const COMMAND_SILENCE_WARNING_MS = 10 * 60_000;

/**
 * How long a command has printed nothing (`10h`), once that is worth a
 * warning. Null for other work, and for a command whose output the provider
 * cannot report: that is unknown, not silent.
 */
export function longSilentCommandAge(
  item: ProviderWorkItem,
  nowMs = Date.now(),
): string | null {
  if (item.kind !== "shell") return null;
  const lastProgressAtMs = parseTimestampMs(item.lastProgressAt);
  if (
    lastProgressAtMs === null ||
    nowMs - lastProgressAtMs < COMMAND_SILENCE_WARNING_MS
  )
    return null;
  return formatBriefAge(item.lastProgressAt);
}

/** Whether the provider wakes its agent about this command, when known. */
export function commandTimeoutText(
  item: ProviderWorkItem,
  t: TranslationFn,
): string | null {
  const seconds = item.notificationTimeoutSeconds;
  if (item.kind !== "shell" || seconds === undefined) return null;
  if (seconds === null) return t("providerWorkNoTimeout");
  return t("providerWorkTimeout", {
    duration:
      seconds < 60 ? `${Math.round(seconds)}s` : `${Math.round(seconds / 60)}m`,
  });
}
