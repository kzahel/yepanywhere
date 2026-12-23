import { useMemo } from "react";
import { useStreamingMarkdownContext } from "../contexts/StreamingMarkdownContext";
import type { StreamingMarkdownCallbacks } from "./useStreamingContent";

export function useStreamingMarkdownCallbacks():
  | StreamingMarkdownCallbacks
  | undefined {
  // Get streaming markdown context for server-rendered markdown streaming
  const streamingMarkdownContext = useStreamingMarkdownContext();

  // Memoize the callbacks object to avoid recreating on every render
  return useMemo<StreamingMarkdownCallbacks | undefined>(() => {
    if (!streamingMarkdownContext) return undefined;
    return {
      onAugment: streamingMarkdownContext.dispatchAugment,
      onPending: streamingMarkdownContext.dispatchPending,
      onStreamEnd: streamingMarkdownContext.dispatchStreamEnd,
      setCurrentMessageId: streamingMarkdownContext.setCurrentMessageId,
      captureHtml: streamingMarkdownContext.captureStreamingHtml,
    };
  }, [streamingMarkdownContext]);
}
