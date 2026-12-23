import type { Process } from "./Process.js";

/** Inputs being prepared for each process, before any queue can show them. */
const preparations = new WeakMap<Process, number>();

/**
 * Hold a process against idle teardown while input for it is prepared.
 * Preparation can await command discovery, a provider command or a settings
 * change, and until it ends the process still reports idle with empty queues.
 */
export async function whilePreparingInput<T>(
  process: Process | undefined,
  prepare: () => T | Promise<T>,
): Promise<T> {
  if (!process) return prepare();
  preparations.set(process, (preparations.get(process) ?? 0) + 1);
  try {
    return await prepare();
  } finally {
    preparations.set(process, preparations.get(process)! - 1);
  }
}

export function isPreparingInput(process: Process): boolean {
  return (preparations.get(process) ?? 0) > 0;
}

/** Whether input besides the caller's own is being prepared. */
export function hasOtherInputPreparation(process: Process): boolean {
  return (preparations.get(process) ?? 0) > 1;
}
