import type { Message } from "../types";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { getCachedTranscriptProjection } from "./transcriptProjection/cache";
import { createTranscriptProjectionCompiler } from "@yep-anywhere/shared/transcript/compiler";
import type { MessageProjectionDiagnostics } from "@yep-anywhere/shared/transcript/messageProjection";
import type { TranscriptProjectionAugments } from "@yep-anywhere/shared/transcript/types";
import {
  isStreamingDebugEnabled,
  logStreamingDebug,
} from "./diagnostics/streamingDebug";
import { applyRecentProjectPathLinks } from "./recentProjectPathLinks";

// Weak input keys share intrinsic decoding across views without retaining history.
const compileTranscriptProjection = createTranscriptProjectionCompiler();

const webProjectionDiagnostics: MessageProjectionDiagnostics = {
  onAssistantMessage(details) {
    // Preserve the historical debug label across the structural refactor.
    logStreamingDebug(
      "[preprocessMessages] Processing assistant message:",
      details,
    );
  },
};

function compileWebTranscriptProjectionBase(
  messages: Message[],
  augments?: TranscriptProjectionAugments,
): RenderItem[] {
  const diagnostics = isStreamingDebugEnabled()
    ? webProjectionDiagnostics
    : undefined;
  return compileTranscriptProjection(messages, augments, diagnostics);
}

function compileWebTranscriptProjectionWithRecentLinks(
  messages: Message[],
  augments?: TranscriptProjectionAugments,
): RenderItem[] {
  return applyRecentProjectPathLinks(
    compileWebTranscriptProjectionBase(messages, augments),
  );
}

export function compileWebTranscriptProjection(
  messages: Message[],
  augments?: TranscriptProjectionAugments,
  recentProjectPathLinksEnabled = false,
): RenderItem[] {
  return recentProjectPathLinksEnabled
    ? compileWebTranscriptProjectionWithRecentLinks(messages, augments)
    : compileWebTranscriptProjectionBase(messages, augments);
}

export function getCachedWebTranscriptProjection(
  messages: Message[],
  augments?: TranscriptProjectionAugments,
  recentProjectPathLinksEnabled = false,
): RenderItem[] {
  return getCachedTranscriptProjection(
    messages,
    augments,
    recentProjectPathLinksEnabled
      ? compileWebTranscriptProjectionWithRecentLinks
      : compileWebTranscriptProjectionBase,
  );
}
