import {
  ALL_PERMISSION_MODES,
  MAX_PATIENT_QUEUE_PATIENCE_SECONDS,
  isTurnEffort,
  type PermissionMode,
  type UserMessageMetadata,
} from "@yep-anywhere/shared";

export interface CreationInputSnapshot {
  schemaVersion: 1;
  automaticSource?: "project-queue";
  /** Server receipt identity only, never taken from composer metadata. */
  nativeReceiptId?: string;
  idleTimeoutSeconds?: number;
  tempId?: string;
  documents?: string[];
  tempIds?: string[];
  priority?: "now" | "next" | "later";
  recapResumeHandled?: true;
  mode?: PermissionMode;
  metadata?: UserMessageMetadata;
}

function text(value: unknown, limit: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > limit)
    throw new Error("Invalid saved input text");
  return value;
}
function timestamp(value: unknown): string | undefined {
  const result = text(value, 40);
  if (result !== undefined && !Number.isFinite(Date.parse(result)))
    throw new Error("Invalid saved input timestamp");
  return result;
}

/** The value itself when absent or valid; anything else is refused. */
function checked<T>(
  value: T | undefined,
  valid: (value: T) => boolean,
  problem: string,
): T | undefined {
  if (value !== undefined && !valid(value)) throw new Error(problem);
  return value;
}

/** Stores a present value; an absent one leaves no key behind. */
function put<T, K extends keyof T>(
  target: T,
  key: K,
  value: T[K] | undefined,
): void {
  if (value !== undefined) target[key] = value;
}

const isBoolean = (value: unknown) => typeof value === "boolean";
const isObject = (value: unknown) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isReceiptId = (value: unknown) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(value);
const isIntegerWithin = (min: number, max: number) => (value: number) =>
  Number.isInteger(value) && value >= min && value <= max;
/** A list of at most `max` entries that all pass `valid`. */
const isListOf =
  (max: number, valid: (value: unknown) => boolean) => (values: unknown) =>
    Array.isArray(values) && values.length <= max && values.every(valid);

/** Trusted initial-message choices; HTTP callers strip actor/receipt/hidden authority first. */
export function snapshotCreationInput(
  input: CreationInputSnapshot,
): CreationInputSnapshot {
  if (input?.schemaVersion !== 1)
    throw new Error("Invalid saved input version");
  const result: CreationInputSnapshot = { schemaVersion: 1 };
  put(
    result,
    "idleTimeoutSeconds",
    checked(
      input.idleTimeoutSeconds,
      (seconds) =>
        Number.isFinite(seconds) &&
        seconds >= 0 &&
        seconds <= Number.MAX_SAFE_INTEGER / 1000,
      "Invalid saved idle timeout",
    ),
  );
  put(result, "tempId", text(input.tempId, 256 * 1024));
  for (const field of ["documents", "tempIds"] as const) {
    const values = checked(
      input[field],
      isListOf(
        64,
        (value) => typeof value === "string" && value.length <= 32768,
      ),
      "Invalid saved input list",
    );
    if (values) result[field] = [...values];
  }
  put(
    result,
    "priority",
    checked(
      input.priority,
      (value) => ["now", "next", "later"].includes(value),
      "Invalid saved input priority",
    ),
  );
  put(
    result,
    "recapResumeHandled",
    checked(
      input.recapResumeHandled,
      (value) => value === true,
      "Invalid input recovery guard",
    ),
  );
  put(
    result,
    "automaticSource",
    checked(
      input.automaticSource,
      (value) => value === "project-queue",
      "Invalid saved automatic input source",
    ),
  );
  put(
    result,
    "nativeReceiptId",
    checked(
      input.nativeReceiptId,
      isReceiptId,
      "Invalid saved native receipt identity",
    ),
  );
  put(
    result,
    "mode",
    checked(
      input.mode,
      (value) => ALL_PERMISSION_MODES.includes(value),
      "Invalid saved input mode",
    ),
  );
  if (input.metadata === undefined) return result;
  return { ...result, metadata: snapshotMetadata(input.metadata) };
}

function snapshotMetadata(m: UserMessageMetadata): UserMessageMetadata {
  if (!isObject(m)) throw new Error("Invalid saved input metadata");
  const metadata: UserMessageMetadata = {};
  put(metadata, "hidden", checked(m.hidden, isBoolean, "Invalid hidden input"));
  const submissionIds = checked(
    m.apiSubmissionIds,
    isListOf(1024, isReceiptId),
    "Invalid saved API input identities",
  );
  if (submissionIds) metadata.apiSubmissionIds = [...submissionIds];
  put(
    metadata,
    "origin",
    checked(
      m.origin,
      (value) =>
        ["user", "coordination", "rendezvous", "automation"].includes(value),
      "Invalid saved input origin",
    ),
  );
  put(
    metadata,
    "deliveryIntent",
    checked(
      m.deliveryIntent,
      (value) => ["direct", "steer", "deferred", "patient"].includes(value),
      "Invalid saved input intent",
    ),
  );
  put(
    metadata,
    "turnEffort",
    checked(m.turnEffort, isTurnEffort, "Invalid saved input effort"),
  );
  for (const key of ["sourceSessionId", "sourceReviewSubmissionId"] as const)
    put(
      metadata,
      key,
      checked(
        text(m[key], 128),
        (value) => /^[\w-]{1,128}$/.test(value),
        "Invalid saved input source id",
      ),
    );
  put(
    metadata,
    "clientTimestamp",
    checked(
      m.clientTimestamp,
      Number.isFinite,
      "Invalid saved input client time",
    ),
  );
  put(metadata, "serverReceivedAt", timestamp(m.serverReceivedAt));
  if (m.composition !== undefined)
    metadata.composition = snapshotComposition(m.composition);
  if (m.speech !== undefined) metadata.speech = snapshotSpeech(m.speech);
  put(
    metadata,
    "patienceSeconds",
    checked(
      m.patienceSeconds,
      isIntegerWithin(0, MAX_PATIENT_QUEUE_PATIENCE_SECONDS),
      "Invalid saved input patience",
    ),
  );
  put(
    metadata,
    "compactAboveContextPercent",
    checked(
      m.compactAboveContextPercent,
      isIntegerWithin(1, 99),
      "Invalid saved input compaction",
    ),
  );
  put(
    metadata,
    "patientSource",
    checked(
      m.patientSource,
      (value) => value === "topic-shift" || value === "patient-default",
      "Invalid saved input patient source",
    ),
  );
  put(
    metadata,
    "steerNow",
    checked(m.steerNow, isBoolean, "Invalid saved input steering"),
  );
  return metadata;
}

function snapshotComposition(
  composition: NonNullable<UserMessageMetadata["composition"]>,
): NonNullable<UserMessageMetadata["composition"]> {
  if (!isObject(composition))
    throw new Error("Invalid saved input composition");
  const result: NonNullable<UserMessageMetadata["composition"]> = {};
  for (const key of [
    "typingStartedAt",
    "typingEndedAt",
    "lastEditedAt",
    "submittedAt",
  ] as const)
    put(result, key, timestamp(composition[key]));
  return result;
}

function snapshotSpeech(
  speech: NonNullable<UserMessageMetadata["speech"]>,
): NonNullable<UserMessageMetadata["speech"]> {
  if (!isObject(speech)) throw new Error("Invalid saved input speech");
  const result: NonNullable<UserMessageMetadata["speech"]> = {};
  put(result, "clientTurnId", text(speech.clientTurnId, 120));
  const transcriptionIds = checked(
    speech.transcriptionIds,
    isListOf(20, () => true),
    "Invalid saved input transcriptions",
  );
  if (transcriptionIds)
    result.transcriptionIds = transcriptionIds.map((id) => {
      if (typeof id !== "string")
        throw new Error("Invalid saved input transcription id");
      return text(id, 120)!;
    });
  return result;
}
