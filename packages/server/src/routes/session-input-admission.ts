import type { PermissionMode, UserMessage } from "../sdk/types.js";
import { whilePreparingInput } from "../supervisor/input-preparation.js";
import type { Process } from "../supervisor/Process.js";
import { isClaudeSdkProviderName } from "./session-provider-resolution.js";

/**
 * Queue admission shared by the composer route and the v0 inputs API, so
 * queued compaction and YA-queue delivery cannot drift between humans and
 * agents. Callers own their request shape, authority and response.
 */
export interface InputAdmissionRefusal {
  status: 400 | 409;
  code: "invalid_request" | "compaction_unsupported";
  message: string;
}

/**
 * Whether the harness answers compaction instructions with a model turn
 * after compacting. `agy` does: the instructions become the request its
 * post-checkpoint turn works on. Claude, Codex and Pi stop after compacting.
 */
export function compactionContinuesWithInstructions(provider: string) {
  return provider === "antigravity";
}

/**
 * Refuses a compaction whose requested `afterCompaction` the harness cannot honour,
 * naming what to send instead.
 */
export function compactionContinuationRefusal(
  provider: string,
  instructions: string | undefined,
  afterCompaction: "stop" | "continue",
): string | undefined {
  const continues =
    !!instructions && compactionContinuesWithInstructions(provider);
  if ((afterCompaction === "continue") === continues) return undefined;
  if (continues)
    return 'Antigravity acts on compaction instructions as its next request after compacting. Send afterCompaction:"continue" with the continuation in instructions and queue no separate continuation prompt, or omit instructions to compact and stop.';
  if (compactionContinuesWithInstructions(provider))
    return 'Antigravity continues after compaction only on instructions: send the continuation as instructions with afterCompaction:"continue".';
  return `${provider} stops after compaction. Send afterCompaction:"stop" and queue the continuation as a separate prompt after this compaction.`;
}

/** Marks the message as an explicit queued compaction, or explains why not. */
export async function prepareQueuedCompaction(
  process: Process,
  message: UserMessage,
  argument: string,
): Promise<InputAdmissionRefusal | undefined> {
  if (
    process.provider !== "codex" &&
    process.provider !== "antigravity" &&
    process.provider !== "pi" &&
    !isClaudeSdkProviderName(process.provider)
  )
    return {
      status: 409,
      code: "compaction_unsupported",
      message: "Queued compaction is unavailable for this provider",
    };
  if (
    message.attachments?.length ||
    message.images?.length ||
    message.documents?.length
  )
    return {
      status: 400,
      code: "invalid_request",
      message: "Queue compaction separately from attachments",
    };
  const commands = await whilePreparingInput(process, () =>
    process.supportedCommands(),
  );
  if (
    !commands?.some((command) => command.name.replace(/^\//, "") === "compact")
  )
    return {
      status: 409,
      code: "compaction_unsupported",
      message: "This session does not advertise compaction",
    };
  if (message.metadata) message.metadata.compactAboveContextPercent = undefined;
  message.queuedCompact = { command: "compact", argument };
  return undefined;
}

/**
 * Holds the message in YA's regular or patient queue until its delivery
 * boundary; an idle process may accept it at once.
 */
export async function deferSessionInput(
  process: Process,
  message: UserMessage,
  options: {
    mode?: PermissionMode;
    /**
     * Runs synchronously immediately before the queue mutation; false
     * abandons admission without queueing.
     */
    beforeDefer?: () => boolean;
  } = {},
): Promise<ReturnType<Process["deferMessage"]>> {
  if (options.mode) process.setPermissionMode(options.mode);
  const result = await whilePreparingInput(process, async () => {
    await process.primeSupportedCommandsForMessage(message);
    if (options.beforeDefer?.() === false)
      return {
        success: false,
        deferred: false,
        error: "Admission was withdrawn",
      };
    return process.deferMessage(message, { promoteIfReady: true });
  });
  if (result.success) await process.waitForPatientQueuePersistenceIdle();
  return result;
}
