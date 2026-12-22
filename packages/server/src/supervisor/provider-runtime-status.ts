import {
  isClaudeProviderName,
  type ProviderName,
  type ProviderRuntimeStatus,
} from "@yep-anywhere/shared";
import type { SDKMessage } from "../sdk/types.js";

const CLAUDE_UNBOUNDED_MAX_RETRIES = 2_147_483_647;

type ProviderRuntimeStatusValue = Exclude<ProviderRuntimeStatus, null>;
type ProviderRuntimeRetryStatus = Extract<
  ProviderRuntimeStatusValue,
  { kind: "retrying" }
>;
type ProviderRuntimeTerminalStatus = Extract<
  ProviderRuntimeStatusValue,
  { kind: "terminal" }
>;
type ProviderRuntimeReason = ProviderRuntimeStatusValue["reason"];

export function extractMessageText(message: SDKMessage): string | undefined {
  const content = message.message?.content;
  if (typeof content === "string") {
    return content.trim() || undefined;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const text = content
    .map((block) => (block.type === "text" ? block.text : undefined))
    .filter((part): part is string => !!part)
    .join("\n")
    .trim();
  return text || undefined;
}

export function isClaudeSdkApiErrorMessage(
  provider: ProviderName,
  message: SDKMessage,
): boolean {
  return (
    isClaudeProviderName(provider) &&
    message.type === "assistant" &&
    message.isApiErrorMessage === true
  );
}

export function isClaudeSdkApiRetryMessage(
  provider: ProviderName,
  message: SDKMessage,
): boolean {
  return (
    isClaudeProviderName(provider) &&
    message.type === "system" &&
    message.subtype === "api_retry"
  );
}

function readFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function readPositiveInteger(value: unknown): number | undefined {
  const number = readFiniteNumber(value);
  if (number === undefined || number <= 0) {
    return undefined;
  }
  return Math.trunc(number);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Accept only a real HTTP status: an integer in 100..599, or a string of
 * decimal digits naming one. Truncating would turn `413.9` into a false 413.
 */
function readHttpStatusCode(value: unknown): number | undefined {
  const status =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : undefined;
  return status !== undefined &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
    ? status
    : undefined;
}

function readCodexHttpStatus(codexErrorInfo: unknown): number | undefined {
  if (!codexErrorInfo || typeof codexErrorInfo !== "object") {
    return undefined;
  }
  for (const value of Object.values(
    codexErrorInfo as Record<string, unknown>,
  )) {
    if (value && typeof value === "object") {
      const status = readHttpStatusCode(
        (value as Record<string, unknown>).httpStatusCode,
      );
      if (status !== undefined) {
        return status;
      }
    }
  }
  return undefined;
}

function normalizeProviderRuntimeReason(error: unknown): ProviderRuntimeReason {
  switch (error) {
    case "rate_limit":
      return "rate_limit";
    case "overloaded":
      return "overloaded";
    case "server_error":
      return "server_error";
    case "network":
      return "network";
    default:
      return "unknown";
  }
}

function normalizeMaxRetries(
  value: unknown,
): ProviderRuntimeRetryStatus["maxRetries"] | undefined {
  const maxRetries = readPositiveInteger(value);
  if (maxRetries === undefined) {
    return undefined;
  }
  return maxRetries >= CLAUDE_UNBOUNDED_MAX_RETRIES ? "unbounded" : maxRetries;
}

export function buildClaudeApiRetryStatus(
  provider: ProviderName,
  previous: ProviderRuntimeStatus,
  message: SDKMessage,
  receivedAt: Date,
): ProviderRuntimeRetryStatus {
  const lastSeenAt = receivedAt.toISOString();
  const httpStatus = readPositiveInteger(message.error_status);
  const attempt = readPositiveInteger(message.attempt);
  const maxRetries = normalizeMaxRetries(message.max_retries);
  const retryDelayMs = readFiniteNumber(message.retry_delay_ms);
  const nonNegativeRetryDelayMs =
    retryDelayMs !== undefined && retryDelayMs >= 0
      ? Math.trunc(retryDelayMs)
      : undefined;
  const retryAt =
    nonNegativeRetryDelayMs !== undefined
      ? new Date(receivedAt.getTime() + nonNegativeRetryDelayMs).toISOString()
      : undefined;

  return {
    kind: "retrying",
    provider,
    reason: normalizeProviderRuntimeReason(message.error),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    startedAt: previous?.kind === "retrying" ? previous.startedAt : lastSeenAt,
    lastSeenAt,
    ...(retryAt ? { retryAt } : {}),
    ...(nonNegativeRetryDelayMs !== undefined
      ? { retryDelayMs: nonNegativeRetryDelayMs }
      : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    ...(maxRetries !== undefined ? { maxRetries } : {}),
    eventCount: previous?.kind === "retrying" ? previous.eventCount + 1 : 1,
    source: "claude.system.api_retry",
  };
}

function normalizeClaudeTerminalReason(
  message: SDKMessage,
): ProviderRuntimeReason {
  const httpStatus = readPositiveInteger(message.apiErrorStatus);
  if (httpStatus === 402 || httpStatus === 429) return "rate_limit";
  if (httpStatus === 529) return "overloaded";

  const providerReason = normalizeProviderRuntimeReason(message.error);
  if (providerReason !== "unknown") return providerReason;
  return httpStatus !== undefined && httpStatus >= 500
    ? "server_error"
    : "unknown";
}

export function buildClaudeApiTerminalStatus(
  provider: ProviderName,
  message: SDKMessage,
  receivedAt: Date,
): ProviderRuntimeTerminalStatus | null {
  if (!isClaudeSdkApiErrorMessage(provider, message)) return null;
  return {
    kind: "terminal",
    provider,
    reason: normalizeClaudeTerminalReason(message),
    message: extractMessageText(message) ?? "Claude API request failed",
    occurredAt: receivedAt.toISOString(),
    source: "claude.assistant.api_error",
  };
}

function readClaudeGatewayCompactionQuotaMessage(
  provider: ProviderName,
  message: SDKMessage,
): string | null {
  if (
    provider !== "claude-gateway" ||
    message.type !== "system" ||
    message.subtype !== "local_command"
  ) {
    return null;
  }
  const content = readNonEmptyString(message.content);
  const prefix =
    "<local-command-stderr>Error during compaction: API Error: 402 ";
  const suffix = "</local-command-stderr>";
  if (!content?.startsWith(prefix) || !content.endsWith(suffix)) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(content.slice(prefix.length, -suffix.length));
  } catch {
    return null;
  }
  const error =
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>).error
      : null;
  if (!error || typeof error !== "object") return null;
  const fields = error as Record<string, unknown>;
  if (fields.code !== "quota_exceeded") return null;
  return readNonEmptyString(fields.message) ?? "Claude Gateway quota exceeded";
}

export function buildClaudeGatewayCompactionQuotaStatus(
  provider: ProviderName,
  message: SDKMessage,
  receivedAt: Date,
): ProviderRuntimeTerminalStatus | null {
  const quotaMessage = readClaudeGatewayCompactionQuotaMessage(
    provider,
    message,
  );
  if (!quotaMessage) return null;
  return {
    kind: "terminal",
    provider,
    reason: "rate_limit",
    message: quotaMessage,
    occurredAt: receivedAt.toISOString(),
    source: "claude.system.local_command.compaction",
  };
}

const CODEX_HTTP_TRANSPORT_ERROR_KEYS = [
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
];

/** HTTP 413: the request body exceeded a size limit on the request path. */
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413;

function normalizeCodexTerminalReason(
  codexErrorInfo: unknown,
  httpStatus: number | undefined,
): ProviderRuntimeReason {
  switch (codexErrorInfo) {
    case "serverOverloaded":
    case "policyCapacityUnavailable":
      return "overloaded";
    case "usageLimitExceeded":
    case "sessionBudgetExceeded":
    case "apiKeySpendLimitExceeded":
    case "projectSpendLimitExceeded":
    case "organizationSpendLimitExceeded":
    case "gatewaySpendLimitExceeded":
    case "rateLimitExceeded":
    case "flexUnavailable":
      return "rate_limit";
    case "internalServerError":
      return "server_error";
    default:
      break;
  }

  if (codexErrorInfo && typeof codexErrorInfo === "object") {
    const keys = Object.keys(codexErrorInfo as Record<string, unknown>);
    if (keys.some((key) => CODEX_HTTP_TRANSPORT_ERROR_KEYS.includes(key))) {
      // Codex reports an HTTP 413 rejection through the same transport
      // variants as a dropped connection. The request reached a server that
      // refused its size, so it is not a network fault. The reason stays in the
      // existing union for older clients. `httpStatus` lets newer clients
      // present size-limit recovery guidance.
      return httpStatus === HTTP_STATUS_PAYLOAD_TOO_LARGE
        ? "unknown"
        : "network";
    }
  }

  return "unknown";
}

export function buildCodexRetryStatus(
  provider: ProviderName,
  previous: ProviderRuntimeStatus,
  message: SDKMessage,
  receivedAt: Date,
): ProviderRuntimeRetryStatus | null {
  if (
    (provider !== "codex" && provider !== "codex-oss") ||
    message.type !== "error" ||
    message.codexWillRetry !== true
  ) {
    return null;
  }

  const lastSeenAt = receivedAt.toISOString();
  const httpStatus = readCodexHttpStatus(message.codexErrorInfo);
  const providerMessage = readNonEmptyString(message.error);
  const details = readNonEmptyString(message.codexAdditionalDetails);
  const turnId = readNonEmptyString(message.codexTurnId);
  const requestId = readNonEmptyString(message.codexRequestId);
  const retryDelayMs = readFiniteNumber(message.codexRetryDelayMs);
  const nonNegativeRetryDelayMs =
    retryDelayMs !== undefined && retryDelayMs >= 0
      ? Math.trunc(retryDelayMs)
      : undefined;
  const retryAt =
    nonNegativeRetryDelayMs !== undefined
      ? new Date(receivedAt.getTime() + nonNegativeRetryDelayMs).toISOString()
      : undefined;
  const attempt = readPositiveInteger(message.codexRetryAttempt);
  const maxRetries = readPositiveInteger(message.codexRetryMaxRetries);

  return {
    kind: "retrying",
    provider,
    reason: normalizeCodexTerminalReason(message.codexErrorInfo, httpStatus),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    startedAt: previous?.kind === "retrying" ? previous.startedAt : lastSeenAt,
    lastSeenAt,
    ...(retryAt ? { retryAt } : {}),
    ...(nonNegativeRetryDelayMs !== undefined
      ? { retryDelayMs: nonNegativeRetryDelayMs }
      : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    ...(maxRetries !== undefined ? { maxRetries } : {}),
    eventCount: previous?.kind === "retrying" ? previous.eventCount + 1 : 1,
    source: "codex.error",
    ...(providerMessage ? { message: providerMessage } : {}),
    ...(details ? { details } : {}),
    ...(turnId ? { turnId } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

export function buildCodexTerminalStatus(
  provider: ProviderName,
  message: SDKMessage,
  receivedAt: Date,
): ProviderRuntimeTerminalStatus | null {
  if (
    (provider !== "codex" && provider !== "codex-oss") ||
    message.type !== "error" ||
    message.codexWillRetry !== false
  ) {
    return null;
  }

  const errorMessage = readNonEmptyString(message.error) ?? "Codex turn failed";
  const turnId = readNonEmptyString(message.codexTurnId);
  const requestId = readNonEmptyString(message.codexRequestId);
  const details = readNonEmptyString(message.codexAdditionalDetails);
  const isProcessExit = message.codexErrorScope === "app_server_process";
  const httpStatus = isProcessExit
    ? undefined
    : readCodexHttpStatus(message.codexErrorInfo);

  return {
    kind: "terminal",
    provider,
    reason: isProcessExit
      ? "server_error"
      : normalizeCodexTerminalReason(message.codexErrorInfo, httpStatus),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    message: errorMessage,
    occurredAt: receivedAt.toISOString(),
    source: isProcessExit ? "codex.app_server_process" : "codex.error",
    ...(turnId ? { turnId } : {}),
    ...(requestId ? { requestId } : {}),
    ...(details ? { details } : {}),
    ...(isProcessExit ? { scope: "provider_process" as const } : {}),
  };
}

export interface AntigravityTerminalErrorFields {
  error: string;
  timestamp?: string;
  shortMessage?: string;
  httpStatus?: number;
  rpcStatus?: string;
  rpcReason?: string;
  quotaResetAt?: string;
  quotaResetDelay?: string;
}

function isAntigravityUserCancelError(
  fields: AntigravityTerminalErrorFields,
): boolean {
  if (fields.rpcStatus === "CANCELLED" || fields.rpcReason === "CANCELLED") {
    return true;
  }
  const text = fields.shortMessage ?? fields.error;
  return (
    /\bcontext canceled by user\b|(?:\bError:\s*)?The stream was interrupted\.?$/i.test(
      text,
    ) ||
    /\bcontext canceled by user\b|(?:\bError:\s*)?The stream was interrupted\.?$/i.test(
      fields.error,
    )
  );
}

function normalizeAntigravityTerminalReason(
  fields: AntigravityTerminalErrorFields,
): ProviderRuntimeReason {
  const { httpStatus, rpcStatus, rpcReason, error } = fields;
  // Check specific Google RPC reasons before generic HTTP/RPC status because
  // capacity exhaustion can arrive with HTTP 429 + RESOURCE_EXHAUSTED.
  if (rpcReason === "MODEL_CAPACITY_EXHAUSTED") {
    return "overloaded";
  }
  if (rpcReason === "QUOTA_EXHAUSTED" || rpcReason === "RATE_LIMIT_EXCEEDED") {
    return "rate_limit";
  }
  if (
    httpStatus === 529 ||
    httpStatus === 503 ||
    rpcStatus === "UNAVAILABLE" ||
    rpcStatus === "OVERLOADED"
  ) {
    return "overloaded";
  }
  if (
    httpStatus === 429 ||
    httpStatus === 402 ||
    rpcStatus === "RESOURCE_EXHAUSTED"
  ) {
    return "rate_limit";
  }
  if (httpStatus !== undefined && httpStatus >= 500) {
    return "server_error";
  }
  if (
    /\bMODEL_CAPACITY_EXHAUSTED\b|\b(?:code|HTTP)\s+(?:503|529)\b|\boverloaded\b/i.test(
      error,
    )
  ) {
    return "overloaded";
  }
  if (
    /\bQUOTA_EXHAUSTED\b|\bRESOURCE_EXHAUSTED\b|\b(?:code|HTTP)\s+429\b|Individual quota reached/i.test(
      error,
    )
  ) {
    return "rate_limit";
  }
  if (/\b(?:code|HTTP)\s+5\d\d\b|\bINTERNAL\b/i.test(error)) {
    return "server_error";
  }
  if (
    /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH)\b|network issue connecting to the server/i.test(
      error,
    )
  ) {
    return "network";
  }
  return "unknown";
}

function buildAntigravityTerminalDetails(
  fields: AntigravityTerminalErrorFields,
  displayMessage: string,
): string | undefined {
  const parts: string[] = [];
  if (fields.quotaResetAt) {
    parts.push(`Quota resets at ${fields.quotaResetAt}`);
  }
  if (fields.error !== displayMessage) {
    parts.push(fields.error);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export function buildAntigravityTerminalStatusFromFields(
  fields: AntigravityTerminalErrorFields,
  source: string,
  fallbackOccurredAt: string,
): ProviderRuntimeTerminalStatus | null {
  if (isAntigravityUserCancelError(fields)) {
    return null;
  }
  const displayMessage = fields.shortMessage ?? fields.error;
  const details = buildAntigravityTerminalDetails(fields, displayMessage);
  const occurredAt =
    fields.timestamp && !Number.isNaN(Date.parse(fields.timestamp))
      ? fields.timestamp
      : fallbackOccurredAt;
  return {
    kind: "terminal",
    provider: "antigravity",
    reason: normalizeAntigravityTerminalReason(fields),
    message: displayMessage,
    occurredAt,
    source,
    ...(details ? { details } : {}),
  };
}

export function buildAntigravityTerminalStatus(
  provider: ProviderName,
  message: SDKMessage,
  receivedAt: Date,
): ProviderRuntimeTerminalStatus | null {
  if (provider !== "antigravity" || message.type !== "error") {
    return null;
  }
  const error = readNonEmptyString(message.error) ?? "Antigravity turn failed";
  const httpStatus = readPositiveInteger(message.antigravityHttpStatus);
  const rpcStatus = readNonEmptyString(message.antigravityRpcStatus);
  const rpcReason = readNonEmptyString(message.antigravityRpcReason);
  const shortMessage = readNonEmptyString(message.antigravityShortMessage);
  const quotaResetAt = readNonEmptyString(message.antigravityQuotaResetAt);
  const quotaResetDelay = readNonEmptyString(
    message.antigravityQuotaResetDelay,
  );
  const timestamp = readNonEmptyString(message.timestamp);
  const source =
    typeof message.uuid === "string" && /:step-\d+$/.test(message.uuid)
      ? "antigravity.db.error_step"
      : "antigravity.error";
  return buildAntigravityTerminalStatusFromFields(
    {
      error,
      ...(timestamp ? { timestamp } : {}),
      ...(shortMessage ? { shortMessage } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(rpcStatus ? { rpcStatus } : {}),
      ...(rpcReason ? { rpcReason } : {}),
      ...(quotaResetAt ? { quotaResetAt } : {}),
      ...(quotaResetDelay ? { quotaResetDelay } : {}),
    },
    source,
    receivedAt.toISOString(),
  );
}

export function providerRuntimeStatusesEqual(
  a: ProviderRuntimeStatus,
  b: ProviderRuntimeStatus,
): boolean {
  if (a === b) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function isProviderRuntimeProgressMessage(message: SDKMessage): boolean {
  return (
    message.type === "assistant" ||
    message.type === "stream_event" ||
    message.type === "result"
  );
}
