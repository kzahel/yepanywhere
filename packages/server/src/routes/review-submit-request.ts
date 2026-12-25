import {
  ALL_PROVIDERS,
  MAX_REVIEW_SUBMISSION_NAME_LENGTH,
  type EffortLevel,
  type ReviewNewSessionOptions,
  type ThinkingConfig,
  isReviewSubmissionId,
} from "@yep-anywhere/shared";

/** A checked `POST /:projectId/review/submit` body. */
export interface ReviewSubmitRequest {
  /** Ids of the pending comments to deliver; never empty. */
  include: string[];
  /** "new", or the session the review continues in. */
  target: string;
  newSession?: ReviewNewSessionOptions;
  /** Set only for the version-2 submissions contract, while it is enabled. */
  submissionId?: string;
  name?: string;
}

export function parseReviewSubmitRequest(
  body: Record<string, unknown>,
  submissionsEnabled: boolean,
): ReviewSubmitRequest | { error: string } {
  const include = parseStringArray(body.include);
  if (!include || include.length === 0) {
    return { error: "include must be a non-empty string array" };
  }
  const target = body.target;
  if (typeof target !== "string") {
    return { error: "target must be 'new' or a session id" };
  }
  const newSession = parseNewSessionOptions(body.newSession);
  if (newSession === null) {
    return { error: "Invalid new-session settings" };
  }
  if (target !== "new" && body.newSession !== undefined) {
    return { error: "newSession options apply only to a new session" };
  }

  const submissionId = submissionsEnabled ? body.submissionId : undefined;
  if (submissionId !== undefined && !isReviewSubmissionId(submissionId)) {
    return { error: "Invalid submissionId" };
  }
  const name = parseSubmissionName(body.name);
  if (name === null) {
    return { error: "Invalid submission name" };
  }
  if (submissionId === undefined && body.name !== undefined) {
    return { error: "name requires submissionId" };
  }
  return { include, target, newSession, submissionId, name };
}

function parseSubmissionName(value: unknown): string | undefined | null {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_REVIEW_SUBMISSION_NAME_LENGTH) {
    return null;
  }
  return trimmed;
}

function parseNewSessionOptions(
  value: unknown,
): ReviewNewSessionOptions | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const options: ReviewNewSessionOptions = {};
  if (record.provider !== undefined) {
    if (
      typeof record.provider !== "string" ||
      !ALL_PROVIDERS.includes(
        record.provider as NonNullable<ReviewNewSessionOptions["provider"]>,
      )
    ) {
      return null;
    }
    options.provider = record.provider as NonNullable<
      ReviewNewSessionOptions["provider"]
    >;
  }
  if (record.model !== undefined) {
    if (
      typeof record.model !== "string" ||
      record.model.trim().length === 0 ||
      record.model.length > 200
    ) {
      return null;
    }
    options.model = record.model;
  }
  if (record.thinking !== undefined) {
    const thinking = parseThinkingConfig(record.thinking);
    if (!thinking) return null;
    options.thinking = thinking;
  }
  if (record.effort !== undefined) {
    if (
      typeof record.effort !== "string" ||
      !EFFORT_LEVELS.includes(record.effort as EffortLevel)
    ) {
      return null;
    }
    options.effort = record.effort as EffortLevel;
  }
  if (record.sourceSessionId !== undefined) {
    if (
      typeof record.sourceSessionId !== "string" ||
      !/^[A-Za-z0-9_-]{1,200}$/.test(record.sourceSessionId)
    ) {
      return null;
    }
    options.sourceSessionId = record.sourceSessionId;
  }
  return options;
}

const EFFORT_LEVELS: readonly EffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function parseThinkingConfig(value: unknown): ThinkingConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const display =
    record.display === undefined
      ? undefined
      : record.display === "summarized" || record.display === "omitted"
        ? record.display
        : null;
  if (display === null) return null;

  if (record.type === "disabled") {
    return record.display === undefined ? { type: "disabled" } : null;
  }
  if (record.type === "adaptive") {
    return {
      type: "adaptive",
      ...(display ? { display } : {}),
    };
  }
  if (record.type === "enabled") {
    if (
      record.budgetTokens !== undefined &&
      (typeof record.budgetTokens !== "number" ||
        !Number.isInteger(record.budgetTokens) ||
        record.budgetTokens <= 0)
    ) {
      return null;
    }
    return {
      type: "enabled",
      ...(typeof record.budgetTokens === "number"
        ? { budgetTokens: record.budgetTokens }
        : {}),
      ...(display ? { display } : {}),
    };
  }
  return null;
}

function parseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}
