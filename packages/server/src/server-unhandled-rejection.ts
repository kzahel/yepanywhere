/**
 * Report an unhandled promise rejection without ending the server. Known SDK
 * transport failures are expected when a provider CLI dies mid-write.
 */
export function reportUnhandledRejection(reason: unknown): void {
  const message =
    reason instanceof Error ? reason.message : String(reason ?? "unknown");
  const stack = reason instanceof Error ? reason.stack : undefined;

  // Known SDK transport errors — these are already handled by Process via
  // isProcessTerminationError when they surface through the iterator, but
  // streamInput failures arrive as unhandled rejections.
  const isTransportError =
    message.includes("ProcessTransport is not ready") ||
    message.includes("not ready for writing");

  if (isTransportError) {
    console.warn(
      `[unhandledRejection] SDK transport error (session process likely died): ${message}`,
    );
  } else {
    console.error(`[unhandledRejection] ${message}`);
    if (stack) {
      console.error(stack);
    }
  }
}
