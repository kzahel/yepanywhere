const FILE_CONTENTION_MS = 1_500;

/**
 * A concurrent reader or virus scanner can briefly hold a Windows file open.
 * Each attempt runs the whole operation, which must recheck its assumptions.
 */
export function retryWindowsFileContention<T>(operation: () => T): T {
  if (process.platform !== "win32") return operation();
  const deadline = performance.now() + FILE_CONTENTION_MS;
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  for (let delayMs = 5; ; delayMs = Math.min(50, delayMs * 2)) {
    try {
      return operation();
    } catch (error) {
      if (
        !["EPERM", "EBUSY", "EACCES"].includes(
          (error as NodeJS.ErrnoException)?.code ?? "",
        ) ||
        performance.now() >= deadline
      )
        throw error;
    }
    Atomics.wait(sleep, 0, 0, delayMs);
  }
}
