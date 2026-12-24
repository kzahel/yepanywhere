/**
 * Augments module - Server-side rendering for streaming content
 *
 * This module provides components for:
 * - Rendering markdown blocks as they stream in from Claude
 * - Computing edit augments with unified diff and syntax highlighting
 * - Transport-agnostic stream augmentation for WebSocket subscriptions
 */

// Message parsing utilities
export {
  extractIdFromAssistant,
  extractMessageIdFromStart,
  extractTextDelta,
  extractTextFromAssistant,
  isStreamingComplete,
  markSubagent,
} from "./message-utils.js";

// Stream augmenter (transport-agnostic)
export {
  createStreamAugmenter,
  type StreamAugmenter,
} from "./stream-augmenter.js";
