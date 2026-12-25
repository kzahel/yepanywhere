/**
 * How long a steer sent straight to a provider process may go unanswered.
 * Matches the RPC timeout a hosted session applies around the same call.
 */
export const STEER_TIMEOUT_MS = 30_000;

/**
 * One deadline for all the requests of a steer. The returned function gives the
 * time left for the next request, and throws instead of letting one start late.
 */
export function startSteerDeadline(
  timeoutMs: number,
  label: string,
): () => number {
  const deadline = Date.now() + timeoutMs;
  return () => {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0)
      throw new Error(`${label} timed out after ${timeoutMs}ms`);
    return remainingMs;
  };
}

/** Reject when `work` has not settled in time; the timer ends with the call. */
export async function withSteerTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}
