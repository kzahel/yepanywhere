import type { ContentBlock } from "../types";

/** One message's content blocks, accumulated from its stream events. */
export interface StreamingState {
  blocks: ContentBlock[];
  isStreaming: boolean;
  /** Tool input per block index, until its deltas form complete JSON. */
  partialInputJson: Map<number, string>;
}

export function createStreamingState(): StreamingState {
  return {
    blocks: [],
    isStreaming: true,
    partialInputJson: new Map(),
  };
}

/** The text or thinking one event carries, for diagnostics. */
export function streamEventText(event: Record<string, unknown>): string {
  const delta = event.delta as Record<string, unknown> | undefined;
  const contentBlock = event.content_block as
    | Record<string, unknown>
    | undefined;
  for (const value of [
    delta?.text,
    delta?.thinking,
    contentBlock?.text,
    contentBlock?.thinking,
  ]) {
    if (typeof value === "string") return value;
  }
  return "";
}

/** Puts a starting block at its index, padding any gap before it. */
export function startStreamingBlock(
  streaming: StreamingState,
  index: number,
  contentBlock: Record<string, unknown>,
): void {
  while (streaming.blocks.length <= index) {
    streaming.blocks.push({ type: "text", text: "" });
  }
  // Preserve tool identity and input along with text/thinking fields. A
  // lossy projection here hides live tool activity until JSONL catch-up.
  streaming.blocks[index] = {
    ...contentBlock,
    type: typeof contentBlock.type === "string" ? contentBlock.type : "text",
  };
}

function appendInputJson(
  streaming: StreamingState,
  index: number,
  block: ContentBlock,
  fragment: string,
): boolean {
  const partialJson = (streaming.partialInputJson.get(index) ?? "") + fragment;
  streaming.partialInputJson.set(index, partialJson);
  try {
    block.input = JSON.parse(partialJson);
    return true;
  } catch {
    // Partial tool input becomes publishable when a later delta
    // completes the JSON value.
    return false;
  }
}

/**
 * Appends one delta to the block at `index`. Returns whether the block now
 * shows something new; a delta for a block that never started is dropped.
 */
export function appendStreamingDelta(
  streaming: StreamingState | undefined,
  index: number,
  delta: Record<string, unknown>,
): boolean {
  const block = streaming?.blocks[index];
  if (!streaming || !block) return false;
  const { type, text, thinking, signature, partial_json: inputJson } = delta;
  if (type === "text_delta" && typeof text === "string") {
    block.text = (block.text ?? "") + text;
    return text.length > 0;
  }
  if (type === "thinking_delta" && typeof thinking === "string") {
    block.thinking = (block.thinking ?? "") + thinking;
    return thinking.length > 0;
  }
  if (type === "signature_delta" && typeof signature === "string") {
    block.signature = (block.signature ?? "") + signature;
    return signature.length > 0;
  }
  if (type === "input_json_delta" && typeof inputJson === "string") {
    return appendInputJson(streaming, index, block, inputJson);
  }
  return false;
}
