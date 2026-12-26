import { randomUUID } from "node:crypto";
import { isClaudeProviderName } from "@yep-anywhere/shared";
import type { Process } from "./Process.js";
import { hasOtherInputPreparation } from "./input-preparation.js";

/** Recheck after each await. An intervening turn can also end at idle. */
export function requireNewTaskIdle(process: Process, intent: number): void {
  if (
    process.state.type !== "idle" ||
    process.configurationHeld ||
    process.inputIntentVersion !== intent ||
    hasOtherInputPreparation(process) ||
    process.isRetainingProviderWork() ||
    process.queueDepth ||
    process.getDeferredQueueSummary().length ||
    process.queuedCompactionBlocksInput
  ) {
    throw new Error("A new task requires an idle session with no queued input");
  }
}

/**
 * Use the queue's reservation, provider-specific completion evidence and
 * timeout. The body stays with the caller so a failed compact cannot send it.
 */
export async function compactIdleForNewTask(process: Process): Promise<void> {
  const intent = process.inputIntentVersion;
  const initial = process.state;
  requireNewTaskIdle(process, intent);
  if (
    !isClaudeProviderName(process.provider) &&
    process.provider !== "codex" &&
    process.provider !== "antigravity"
  )
    throw new Error("New-task compaction is unavailable for this provider");
  const commands = await process.supportedCommands();
  if (!commands?.some(({ name }) => name.replace(/^\//, "") === "compact"))
    throw new Error("This session does not advertise compaction");
  requireNewTaskIdle(process, intent);
  if (process.state !== initial)
    throw new Error("The session changed during compaction preparation");

  const tempId = `new-task-compact-${randomUUID()}`;
  const entry = () =>
    process.getDeferredQueueSummary().find((item) => item.tempId === tempId);
  let unsubscribe: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      unsubscribe = process.subscribe((event) => {
        if (event.type === "terminated") reject(new Error(event.reason));
        if (event.type === "error") reject(event.error);
        if (event.type !== "deferred-queue" || event.tempId !== tempId) return;
        if (event.reason === "promoted") return resolve();
        const gate = entry()?.compactionGate;
        if (
          event.reason === "cancelled" ||
          gate?.state === "failed" ||
          gate?.state === "unconfirmed"
        )
          reject(
            new Error(gate?.reason ?? "New-task compaction was cancelled"),
          );
      });
      const queued = process.deferMessage({
        text: "/compact",
        tempId,
        queuedCompact: { command: "compact", argument: "" },
        metadata: { deliveryIntent: "deferred" },
      });
      if (!queued.success || entry()?.compactionGate?.state !== "compacting")
        reject(
          new Error(
            queued.error ?? "New-task compaction could not start immediately",
          ),
        );
    });
    requireNewTaskIdle(process, intent);
  } finally {
    unsubscribe?.();
    // An unconfirmed provider operation stays reserved until it settles.
    if (entry()?.cancellable) process.cancelDeferredMessage(tempId);
  }
}
