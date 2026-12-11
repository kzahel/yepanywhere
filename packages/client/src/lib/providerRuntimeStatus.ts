import type { useI18n } from "../i18n";
import { getProvider } from "../providers/registry";
import type { InboxProviderRuntimeStatus } from "../api/inbox";
import type { ProviderRuntimeStatus } from "../types";
import { parseTimestampMs } from "./messageAge";

type Translate = ReturnType<typeof useI18n>["t"];

export type ProviderRuntimeTone = "warn" | "danger";

export interface ProviderRuntimeDisplay {
  label: string;
  summary: string;
  retryAtMs: number | null;
  tone: ProviderRuntimeTone;
  title: string;
}

type ProviderRuntimeReasonFields = Pick<
  Exclude<ProviderRuntimeStatus, null>,
  "provider" | "reason" | "httpStatus"
>;

type ProviderRuntimeRequestSizeFields = Pick<
  ProviderRuntimeReasonFields,
  "provider"
> &
  Partial<Pick<ProviderRuntimeReasonFields, "httpStatus">>;

const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413;

/**
 * A Codex HTTP 413 means the request body exceeded a size limit somewhere on
 * its path (a router such as AAR, a proxy, or the provider). Retrying or
 * resending the same history can hit it again, so it gets its own
 * presentation. The recovery copy names Codex transports, so other providers
 * keep their generic presentation.
 */
export function isProviderRuntimeRequestTooLarge(
  status: ProviderRuntimeRequestSizeFields,
): boolean {
  return (
    status.provider === "codex" &&
    status.httpStatus === HTTP_STATUS_PAYLOAD_TOO_LARGE
  );
}

export function getProviderRuntimeReasonLabel(
  status: Pick<ProviderRuntimeReasonFields, "reason"> &
    ProviderRuntimeRequestSizeFields,
  t: Translate,
): string {
  if (isProviderRuntimeRequestTooLarge(status)) {
    return t("providerRuntimeReasonRequestTooLarge");
  }
  switch (status.reason) {
    case "rate_limit":
      return t("providerRuntimeReasonRateLimit");
    case "overloaded":
      return t("providerRuntimeReasonOverloaded");
    case "server_error":
      return t("providerRuntimeReasonServerError");
    case "network":
      return t("providerRuntimeReasonNetwork");
    default:
      // A newer server may send a reason this client does not know yet.
      return t("providerRuntimeReasonUnknown");
  }
}

/** Recovery step for a status whose cause the user can act on, if any. */
export function getProviderRuntimeGuidance(
  status: ProviderRuntimeRequestSizeFields,
  t: Translate,
): string | null {
  return isProviderRuntimeRequestTooLarge(status)
    ? t("providerRuntimeRequestTooLargeGuidance")
    : null;
}

function formatRetryClockTime(timestampMs: number): string {
  return new Date(timestampMs).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Accepts a full status or the inbox row summary, which omits diagnostics. */
export function describeProviderRuntimeStatus(
  status: ProviderRuntimeStatus | InboxProviderRuntimeStatus,
  t: Translate,
): ProviderRuntimeDisplay | null {
  if (!status) {
    return null;
  }

  const provider = getProvider(status.provider).displayName;
  const reason = getProviderRuntimeReasonLabel(status, t);
  const requestTooLarge = isProviderRuntimeRequestTooLarge(status);
  const label =
    status.kind === "terminal"
      ? t("toolbarProviderRuntimeStopped", { provider })
      : status.reason === "rate_limit"
        ? t("toolbarProviderRuntimeRateLimited", { provider })
        : t("toolbarProviderRuntimeRetrying", { provider });
  // Touch devices have no hover title, so a retry whose cause the user must
  // act on names that cause in the visible summary.
  const retryLabel = requestTooLarge
    ? t("toolbarProviderRuntimeRetryingReason", { label, reason })
    : label;
  const retryAtMs =
    status.kind === "retrying" ? parseTimestampMs(status.retryAt) : null;
  const summary =
    status.kind === "terminal"
      ? t("toolbarProviderRuntimeStoppedReason", { label, reason })
      : retryAtMs !== null
        ? t("toolbarProviderRuntimeRetryAt", {
            label: retryLabel,
            time: formatRetryClockTime(retryAtMs),
          })
        : retryLabel;
  const title = [
    summary,
    status.kind === "terminal"
      ? status.scope === "provider_process"
        ? t("providerRuntimeProcessTerminalTitle")
        : requestTooLarge
          ? t("providerRuntimeRequestTooLargeTerminalTitle")
          : t("providerRuntimeTerminalTitle")
      : requestTooLarge
        ? t("providerRuntimeRequestTooLargeRetryingTitle")
        : t("providerRuntimeRetryingTitle"),
    t("providerRuntimeReasonTitle", {
      reason,
    }),
    getProviderRuntimeGuidance(status, t),
    status.message ?? null,
    "details" in status ? (status.details ?? null) : null,
    status.httpStatus !== undefined
      ? t("providerRuntimeHttpStatusTitle", { status: status.httpStatus })
      : null,
    status.kind === "retrying" && "lastSeenAt" in status
      ? t("providerRuntimeLastSeenTitle", { time: status.lastSeenAt })
      : null,
    status.kind === "terminal"
      ? t("providerRuntimeOccurredTitle", { time: status.occurredAt })
      : null,
    status.source
      ? t("providerRuntimeSourceTitle", { source: status.source })
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    label,
    summary,
    retryAtMs,
    tone: status.kind === "terminal" ? "danger" : "warn",
    title,
  };
}
