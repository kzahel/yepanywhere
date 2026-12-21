import type { SDKMessage as AgentSDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { PromptCacheRefreshResult } from "./types.js";

function numericField(source: unknown, field: string): number | undefined {
  if (!source || typeof source !== "object") {
    return undefined;
  }
  const value = (source as Record<string, unknown>)[field];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/** Token usage a prompt-cache keepalive reply reports, in any SDK spelling. */
export function extractPromptCacheRefreshUsage(
  message: AgentSDKMessage,
): PromptCacheRefreshResult["usage"] | undefined {
  const record = message as {
    usage?: unknown;
    modelUsage?: unknown;
    message?: { usage?: unknown };
  };
  const usage =
    record.usage ?? record.modelUsage ?? record.message?.usage ?? null;
  if (!usage) {
    return undefined;
  }

  const result: NonNullable<PromptCacheRefreshResult["usage"]> = {};
  const inputTokens =
    numericField(usage, "input_tokens") ?? numericField(usage, "inputTokens");
  const outputTokens =
    numericField(usage, "output_tokens") ?? numericField(usage, "outputTokens");
  const cacheReadTokens =
    numericField(usage, "cache_read_input_tokens") ??
    numericField(usage, "cached_input_tokens") ??
    numericField(usage, "cacheReadTokens");
  const cacheCreationTokens =
    numericField(usage, "cache_creation_input_tokens") ??
    numericField(usage, "cacheCreationTokens");

  if (inputTokens !== undefined) result.inputTokens = inputTokens;
  if (outputTokens !== undefined) result.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) result.cacheReadTokens = cacheReadTokens;
  if (cacheCreationTokens !== undefined) {
    result.cacheCreationTokens = cacheCreationTokens;
  }

  return Object.keys(result).length > 0 ? result : undefined;
}
