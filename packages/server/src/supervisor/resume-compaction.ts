import type { SessionMetadataService } from "../metadata/index.js";
import { normalizeSlashCommandName } from "../sdk/slashCommandEmulation.js";
import type { SDKMessage, UserMessage } from "../sdk/types.js";
import type { Process } from "./Process.js";
import { queueProcessMessage } from "./queue-process-message.js";
import type { ProcessEvent } from "./types.js";
import type { ProviderName } from "@yep-anywhere/shared";

const RESUME_COMPACT_WAIT_MS = 3 * 60 * 1000;

export type ResumeMode = "full" | "compact-first";

export type ResumeCompactionAttempt =
  | { status: "completed"; command: string }
  | { status: "timed-out"; command: string; timeoutMs: number }
  | { status: "failed"; command?: string; reason: string }
  | { status: "unavailable"; reason: string }
  | { status: "skipped"; reason: string };

export class ResumeCompactionError extends Error {
  readonly sessionId: string;
  readonly provider: ProviderName;
  readonly attempt: ResumeCompactionAttempt;
  readonly recovery = "full-resume" as const;

  constructor(params: {
    sessionId: string;
    provider: ProviderName;
    attempt: ResumeCompactionAttempt;
  }) {
    super(describeResumeCompactionAttempt(params.attempt));
    this.name = "ResumeCompactionError";
    this.sessionId = params.sessionId;
    this.provider = params.provider;
    this.attempt = params.attempt;
  }
}

function describeResumeCompactionAttempt(
  attempt: ResumeCompactionAttempt,
): string {
  switch (attempt.status) {
    case "completed":
      return `Compact-first resume completed with /${attempt.command}`;
    case "timed-out":
      return `Compact-first resume timed out after ${attempt.timeoutMs}ms waiting for /${attempt.command}`;
    case "failed":
      return attempt.command
        ? `Compact-first resume failed after /${attempt.command}: ${attempt.reason}`
        : `Compact-first resume failed: ${attempt.reason}`;
    case "unavailable":
      return `Compact-first resume unavailable: ${attempt.reason}`;
    case "skipped":
      return `Compact-first resume skipped: ${attempt.reason}`;
  }
}

export function isCompactBoundaryMessage(message: SDKMessage): boolean {
  return message.type === "system" && message.subtype === "compact_boundary";
}

function compactFailureReason(message: SDKMessage): string | null {
  if (
    message.type !== "system" ||
    message.subtype !== "status" ||
    message.compact_result !== "failed"
  ) {
    return null;
  }
  return typeof message.compact_error === "string" && message.compact_error
    ? message.compact_error
    : "provider reported compaction failure";
}

export function isCompactSuccessStatus(message: SDKMessage): boolean {
  return (
    message.type === "system" &&
    message.subtype === "status" &&
    message.compact_result === "success"
  );
}

function watchResumeCompaction(
  process: Process,
  command: string,
  timeoutMs = RESUME_COMPACT_WAIT_MS,
): {
  promise: Promise<ResumeCompactionAttempt>;
  cancel: () => void;
} {
  let finished = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;

  const finish = (attempt: ResumeCompactionAttempt) => {
    if (finished) {
      return;
    }
    finished = true;
    if (timeout) {
      clearTimeout(timeout);
    }
    unsubscribe?.();
    resolve(attempt);
  };

  let resolve!: (attempt: ResumeCompactionAttempt) => void;
  const promise = new Promise<ResumeCompactionAttempt>((innerResolve) => {
    resolve = innerResolve;
  });

  timeout = setTimeout(
    () => finish({ status: "timed-out", command, timeoutMs }),
    timeoutMs,
  );
  timeout.unref?.();

  unsubscribe = process.subscribe((event: ProcessEvent) => {
    if (event.type === "message") {
      const failedReason = compactFailureReason(event.message);
      if (failedReason) {
        finish({ status: "failed", command, reason: failedReason });
        return;
      }
      if (
        isCompactBoundaryMessage(event.message) ||
        isCompactSuccessStatus(event.message)
      ) {
        finish({ status: "completed", command });
      }
      return;
    }
    if (event.type === "error") {
      finish({
        status: "failed",
        command,
        reason: event.error.message,
      });
      return;
    }
    if (event.type === "terminated") {
      finish({
        status: "failed",
        command,
        reason: event.reason,
      });
    }
  });

  return {
    promise,
    cancel: () =>
      finish({
        status: "failed",
        command,
        reason: "compact command was not queued",
      }),
  };
}

async function findResumeCompactCommand(
  process: Process,
): Promise<
  | { ok: true; command: string }
  | { ok: false; attempt: ResumeCompactionAttempt }
> {
  if (!process.supportsDynamicCommands) {
    return {
      ok: false,
      attempt: {
        status: "unavailable",
        reason: "provider process does not advertise slash commands",
      },
    };
  }

  let commands: Awaited<ReturnType<Process["supportedCommands"]>>;
  try {
    commands = await process.supportedCommands();
  } catch (error) {
    return {
      ok: false,
      attempt: {
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }

  const command = commands
    ?.map((candidate) => normalizeSlashCommandName(candidate.name))
    .find((name) => name === "compact" || name === "compress");

  if (!command) {
    return {
      ok: false,
      attempt: {
        status: "unavailable",
        reason: "no compact/compress slash command advertised",
      },
    };
  }

  return { ok: true, command };
}

export async function tryResumeCompaction(
  process: Process,
  options?: {
    allowNonIdleStart?: boolean;
    expectedInputIntentVersion?: number;
  },
): Promise<ResumeCompactionAttempt> {
  if (
    options?.expectedInputIntentVersion !== undefined &&
    process.inputIntentVersion !== options.expectedInputIntentVersion
  ) {
    return {
      status: "skipped",
      reason: "new input arrived before compaction started",
    };
  }
  if (!options?.allowNonIdleStart && process.state.type !== "idle") {
    return {
      status: "skipped",
      reason: `process was ${process.state.type}`,
    };
  }

  const command = await findResumeCompactCommand(process);
  if (!command.ok) {
    return command.attempt;
  }
  if (
    options?.expectedInputIntentVersion !== undefined &&
    process.inputIntentVersion !== options.expectedInputIntentVersion
  ) {
    return {
      status: "skipped",
      reason: "new input arrived before compaction started",
    };
  }
  if (!options?.allowNonIdleStart && process.state.type !== "idle") {
    return {
      status: "skipped",
      reason: `process became ${process.state.type}`,
    };
  }

  const watcher = watchResumeCompaction(process, command.command);
  const providerResult = await process.runProviderCommand(command.command);
  if (providerResult.handled) {
    if (providerResult.error) {
      watcher.cancel();
      return {
        status: "failed",
        command: command.command,
        reason: providerResult.error,
      };
    }
    return watcher.promise;
  }

  const queued = process.queueMessage(
    // Hidden: native compaction shows no `/compact` user turn, so neither
    // should YA-initiated compaction (resume-time or threshold-triggered).
    { text: `/${command.command}`, metadata: { hidden: true } },
    { allowSteer: false },
  );
  if (!queued.success) {
    watcher.cancel();
    return {
      status: "failed",
      command: command.command,
      reason: queued.error ?? "compact command was not accepted",
    };
  }

  return watcher.promise;
}

export async function queueAfterResumeCompaction(params: {
  process: Process;
  sessionId: string;
  message: UserMessage;
  allowNonIdleStart?: boolean;
  sessionMetadataService: SessionMetadataService | undefined;
}): Promise<void> {
  const attempt = await tryResumeCompaction(params.process, {
    allowNonIdleStart: params.allowNonIdleStart,
  });
  if (attempt.status !== "completed") {
    throw new ResumeCompactionError({
      sessionId: params.sessionId,
      provider: params.process.provider,
      attempt,
    });
  }

  const queued = await queueProcessMessage(
    params.process,
    params.message,
    params.sessionMetadataService,
    { allowSteer: false },
  );
  if (!queued.success) {
    throw new Error(queued.error ?? "Failed to queue message after compact");
  }
}
