import {
  type ProjectQueueMessage,
  type ProjectQueueStagedAttachments,
  type ProjectQueueTarget,
  QUEUEABLE_YA_COMMANDS,
  type QueuedYaCommand,
  type QueuedYaCommandProblem,
  type StagedAttachmentRef,
  type UploadedFile,
  queuedYaCommandForText,
  hasTaskBoundary,
  readQueuedYaCommand,
} from "@yep-anywhere/shared";
import {
  isRecord,
  optionalPermissionMode,
  optionalString,
  ProjectQueueValidationError,
} from "./project-queue-target.js";

/**
 * Validation of a Project Queue item's message (topics/project-queue.md),
 * including its attachments and the YA command a tagged item runs.
 */

function normalizeUploadedFile(value: unknown, index: number): UploadedFile {
  if (!isRecord(value)) {
    throw new ProjectQueueValidationError(
      `message.attachments[${index}] must be an object`,
    );
  }

  const id = optionalString(value.id, `message.attachments[${index}].id`);
  const originalName = optionalString(
    value.originalName,
    `message.attachments[${index}].originalName`,
  );
  const name = optionalString(value.name, `message.attachments[${index}].name`);
  const filePath = optionalString(
    value.path,
    `message.attachments[${index}].path`,
  );
  const mimeType = optionalString(
    value.mimeType,
    `message.attachments[${index}].mimeType`,
  );
  if (!id || !originalName || !name || !filePath || !mimeType) {
    throw new ProjectQueueValidationError(
      `message.attachments[${index}] is missing required fields`,
    );
  }
  if (typeof value.size !== "number" || !Number.isFinite(value.size)) {
    throw new ProjectQueueValidationError(
      `message.attachments[${index}].size must be a number`,
    );
  }

  const width =
    typeof value.width === "number" && Number.isFinite(value.width)
      ? value.width
      : undefined;
  const height =
    typeof value.height === "number" && Number.isFinite(value.height)
      ? value.height
      : undefined;

  return {
    id,
    originalName,
    name,
    path: filePath,
    size: value.size,
    mimeType,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

function normalizeStagedAttachmentRef(
  value: unknown,
  index: number,
): StagedAttachmentRef {
  if (!isRecord(value)) {
    throw new ProjectQueueValidationError(
      `message.stagedAttachments.refs[${index}] must be an object`,
    );
  }

  const id = optionalString(
    value.id,
    `message.stagedAttachments.refs[${index}].id`,
  );
  const refBatchId = optionalString(
    value.batchId,
    `message.stagedAttachments.refs[${index}].batchId`,
  );
  const originalName = optionalString(
    value.originalName,
    `message.stagedAttachments.refs[${index}].originalName`,
  );
  const name = optionalString(
    value.name,
    `message.stagedAttachments.refs[${index}].name`,
  );
  const mimeType = optionalString(
    value.mimeType,
    `message.stagedAttachments.refs[${index}].mimeType`,
  );
  const createdAt = optionalString(
    value.createdAt,
    `message.stagedAttachments.refs[${index}].createdAt`,
  );
  const updatedAt = optionalString(
    value.updatedAt,
    `message.stagedAttachments.refs[${index}].updatedAt`,
  );
  if (
    !id ||
    !refBatchId ||
    !originalName ||
    !name ||
    !mimeType ||
    !createdAt ||
    !updatedAt
  ) {
    throw new ProjectQueueValidationError(
      `message.stagedAttachments.refs[${index}] is missing required fields`,
    );
  }
  if (typeof value.size !== "number" || !Number.isFinite(value.size)) {
    throw new ProjectQueueValidationError(
      `message.stagedAttachments.refs[${index}].size must be a number`,
    );
  }

  const width =
    typeof value.width === "number" && Number.isFinite(value.width)
      ? value.width
      : undefined;
  const height =
    typeof value.height === "number" && Number.isFinite(value.height)
      ? value.height
      : undefined;

  return {
    id,
    batchId: refBatchId,
    originalName,
    name,
    size: value.size,
    mimeType,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    createdAt,
    updatedAt,
  };
}

function normalizeStagedAttachments(
  value: unknown,
): ProjectQueueStagedAttachments {
  if (!isRecord(value)) {
    throw new ProjectQueueValidationError(
      "message.stagedAttachments must be an object",
    );
  }
  const batchId = optionalString(
    value.batchId,
    "message.stagedAttachments.batchId",
  );
  const updatedAt = optionalString(
    value.updatedAt,
    "message.stagedAttachments.updatedAt",
  );
  if (!batchId || !updatedAt) {
    throw new ProjectQueueValidationError(
      "message.stagedAttachments is missing required fields",
    );
  }
  if (!Array.isArray(value.refs)) {
    throw new ProjectQueueValidationError(
      "message.stagedAttachments.refs must be an array",
    );
  }
  // Synced drafts can combine batches; staging validates each canonical ref
  // in the queuing account's store before taking ownership.
  const refs = value.refs.map(normalizeStagedAttachmentRef);
  if (refs.length === 0) {
    throw new ProjectQueueValidationError(
      "message.stagedAttachments.refs must not be empty",
    );
  }
  return { batchId, refs, updatedAt };
}

export function normalizeMessage(raw: unknown): ProjectQueueMessage {
  if (!isRecord(raw)) {
    throw new ProjectQueueValidationError("message must be an object");
  }
  if (typeof raw.text !== "string") {
    throw new ProjectQueueValidationError("message.text is required");
  }
  const text = raw.text;
  const mode = optionalPermissionMode(raw.mode);
  const attachments =
    raw.attachments === undefined
      ? undefined
      : Array.isArray(raw.attachments)
        ? raw.attachments.map(normalizeUploadedFile)
        : (() => {
            throw new ProjectQueueValidationError(
              "message.attachments must be an array",
            );
          })();
  const stagedAttachments =
    raw.stagedAttachments === undefined
      ? undefined
      : normalizeStagedAttachments(raw.stagedAttachments);
  if (!text.trim() && !attachments?.length && !stagedAttachments?.refs.length) {
    throw new ProjectQueueValidationError(
      "message.text, message.attachments, or message.stagedAttachments is required",
    );
  }

  const yaCommand = normalizeYaCommand(raw.yaCommand);
  if (yaCommand && (attachments?.length || stagedAttachments?.refs.length)) {
    throw new ProjectQueueValidationError(
      "message.yaCommand cannot carry attachments",
    );
  }

  return {
    text,
    ...(attachments?.length ? { attachments } : {}),
    ...(stagedAttachments ? { stagedAttachments } : {}),
    ...(mode ? { mode } : {}),
    ...(isRecord(raw.metadata) ? { metadata: raw.metadata } : {}),
    ...(yaCommand ? { yaCommand } : {}),
  };
}

/**
 * The shape of the tag marking a message as a YA-emulated command the
 * scheduler runs at dispatch instead of sending `text` to the provider
 * (topics/project-queue.md § Queued YA commands). Only the names with a
 * server execution path are accepted, so an unknown name is a rejected
 * request rather than a command line silently delivered as prose. What the
 * tag runs is decided by `queuedYaCommandToRun`, never by this stored copy.
 */
function normalizeYaCommand(raw: unknown): QueuedYaCommand | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new ProjectQueueValidationError(
      "message.yaCommand must be an object",
    );
  }
  const name = raw.name;
  if (
    typeof name !== "string" ||
    !(QUEUEABLE_YA_COMMANDS as readonly string[]).includes(name)
  ) {
    throw new ProjectQueueValidationError(
      `message.yaCommand.name must be one of ${QUEUEABLE_YA_COMMANDS.join(", ")}`,
    );
  }
  const argument = raw.argument;
  if (argument !== undefined && typeof argument !== "string") {
    throw new ProjectQueueValidationError(
      "message.yaCommand.argument must be a string",
    );
  }
  return { name: name as QueuedYaCommand["name"], argument: argument ?? "" };
}

/** Why a queued command's argument cannot run, as a queue error message. */
export function describeQueuedYaCommandProblem(
  command: QueuedYaCommand,
  problem: QueuedYaCommandProblem,
): string {
  if (problem === "clear-zero") {
    return "Queued /clear needs a turn number: /clear 0 starts a new session, so queue a new session instead";
  }
  const commandText = command.argument
    ? `/${command.name} ${command.argument}`
    : `/${command.name}`;
  return `Cannot read queued ${commandText}; use /clear N or /clearloop [N] M: prompt`;
}

/**
 * The YA command a tagged item runs, derived from `message.text` alone, or
 * undefined for an untagged item. An edit or retarget therefore changes what
 * runs together with what the queue shows. Throws when the text no longer
 * spells the tagged command, its argument cannot run, or the target is not an
 * existing session: a command line must never reach a provider as a prompt,
 * and a malformed one is refused when queued, not when the project goes quiet.
 */
export function queuedYaCommandToRun(item: {
  target: ProjectQueueTarget;
  message: ProjectQueueMessage;
}): QueuedYaCommand | undefined {
  if (hasTaskBoundary(item.message.text.trimStart()))
    throw new ProjectQueueValidationError(
      "Send task boundaries directly to an idle session.",
    );
  const tag = item.message.yaCommand;
  if (!tag) return undefined;
  const command = queuedYaCommandForText(item.message.text);
  if (!command || command.name !== tag.name) {
    throw new ProjectQueueValidationError(
      `Queued /${tag.name} item text no longer spells /${tag.name}; edit the text or remove the command tag to queue it as a prompt`,
    );
  }
  if (item.target.type !== "existing-session") {
    throw new ProjectQueueValidationError(
      `Queued /${command.name} runs against an existing session and cannot target a new session`,
    );
  }
  const reading = readQueuedYaCommand(command);
  if (!reading.ok) {
    throw new ProjectQueueValidationError(
      describeQueuedYaCommandProblem(command, reading.problem),
    );
  }
  return command;
}

/** The message with its tag re-derived from its text, or unchanged. */
export function withDerivedYaCommand(
  target: ProjectQueueTarget,
  message: ProjectQueueMessage,
): ProjectQueueMessage {
  const yaCommand = queuedYaCommandToRun({ target, message });
  return yaCommand ? { ...message, yaCommand } : message;
}
