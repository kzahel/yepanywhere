import { randomUUID } from "node:crypto";
import type { PermissionMode, ProviderName } from "@yep-anywhere/shared";
import { userMessageWithInlineImages } from "../sdk/messageQueue.js";
import type { UserMessage } from "../sdk/types.js";

/**
 * An input as it enters the provider's queue: with its UUID (the one both
 * the stream's user row and the provider's message use), and with the
 * standing permission mode when the input names none, so a mode chosen
 * since launch reaches providers that apply one per turn
 * (topics/permission-mode.md, "Provider Adapter Invariants").
 */
export function providerInput(
  message: UserMessage,
  standingMode: PermissionMode,
): UserMessage & { uuid: string } {
  return {
    ...message,
    uuid: message.uuid ?? randomUUID(),
    mode: message.mode ?? standingMode,
  };
}

/** Pi's queue UUID deduplicates its later echo, so include the images here. */
export function providerUserEchoContent(
  provider: ProviderName,
  text: string,
  images: UserMessage["images"],
) {
  return provider === "pi" && images?.length
    ? userMessageWithInlineImages(text, images)
    : text;
}

/**
 * Single decision point for whether a queued user message is hidden from the
 * transcript UI. Currently true only for YA-injected control commands — the
 * `/compact` YA queues for compaction, which native auto-compaction shows no
 * user turn for. This is deliberately NOT folded into `shouldEmitMessage`
 * (which must stay an unconditional `return true` for provider-stream
 * messages); it gates only the optimistic user echo at queue time. Routing
 * every hide through this one predicate lets a future "show hidden" UI render
 * these consistently (e.g. hyper-collapsed) instead of each call site
 * suppressing ad hoc. See topics/injected-message-visibility.md.
 */
export function isHiddenInjectedMessage(message: UserMessage): boolean {
  return message.metadata?.hidden === true;
}
