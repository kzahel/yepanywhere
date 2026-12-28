import { setTimeout as sleepFor } from "node:timers/promises";

const FILE_CONTENTION_MS = 1_500;

function isFileContention(error) {
  return ["EPERM", "EBUSY", "EACCES"].includes(error?.code);
}

/**
 * A concurrent reader or virus scanner can briefly hold a Windows file open.
 * Each attempt runs the whole operation, which must recheck its assumptions.
 */
export function retryWindowsFileContention(operation) {
  if (process.platform !== "win32") return operation();
  const deadline = performance.now() + FILE_CONTENTION_MS;
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  for (let delayMs = 5; ; delayMs = Math.min(50, delayMs * 2)) {
    try {
      return operation();
    } catch (error) {
      if (!isFileContention(error) || performance.now() >= deadline)
        throw error;
    }
    Atomics.wait(sleep, 0, 0, delayMs);
  }
}

/**
 * The same retry without holding the event loop between attempts. An aborted
 * signal starts no further attempt.
 */
export async function retryWindowsFileContentionAsync(operation, signal) {
  signal?.throwIfAborted();
  if (process.platform !== "win32") return operation();
  const deadline = performance.now() + FILE_CONTENTION_MS;
  for (let delayMs = 5; ; delayMs = Math.min(50, delayMs * 2)) {
    try {
      return await operation();
    } catch (error) {
      if (!isFileContention(error) || performance.now() >= deadline)
        throw error;
    }
    await sleepFor(delayMs, undefined, { signal });
    signal?.throwIfAborted();
  }
}
