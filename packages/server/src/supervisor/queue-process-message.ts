import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import { parseSlashCommandSubmission } from "../sdk/slashCommandEmulation.js";
import type { UserMessage } from "../sdk/types.js";
import { whilePreparingInput } from "./input-preparation.js";
import type { Process } from "./Process.js";
import { dispatchProviderCommand } from "./provider-command.js";

/** Deliver a message to a live process, or run the native command it names. */
export function queueProcessMessage(
  process: Process,
  message: UserMessage,
  metadata: SessionMetadataService | undefined,
  options?: { allowSteer?: boolean },
): Promise<ReturnType<Process["queueMessage"]>> {
  // Record delivery intent before slash-command discovery or any other
  // awaited preparation. Speculative idle work must yield as soon as input
  // arrives, even while the process still reports `idle`.
  process.noteInputIntent();
  return whilePreparingInput(process, async () => {
    // Meant for a boss at rest; the user's own message took the news with it.
    if (
      message.automaticSource === "project-boss" &&
      process.state.type !== "idle"
    )
      return { success: false, error: "The session is working" };
    if (message.queuedCompact || process.queuedCompactionBlocksInput)
      return process.deferMessage(message);
    await process.primeSupportedCommandsForMessage(message);
    const command = parseSlashCommandSubmission(message.text);
    if (command) {
      const result = await dispatchProviderCommand(
        process,
        command,
        message.tempId,
        metadata,
      );
      if (result.handled)
        return result.error
          ? { success: false, error: result.error }
          : { success: true };
    }
    return process.queueMessage(message, {
      allowSteer: options?.allowSteer,
    });
  });
}
