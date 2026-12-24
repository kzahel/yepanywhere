export function isStreamingDebugEnabled(): boolean {
  return typeof window !== "undefined" && Boolean(window.__STREAMING_DEBUG__);
}

/** Logs only while `window.__STREAMING_DEBUG__` is set from the console. */
export function logStreamingDebug(...args: unknown[]): void {
  if (isStreamingDebugEnabled()) console.log(...args);
}
