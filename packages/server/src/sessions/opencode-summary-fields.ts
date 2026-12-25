import {
  type OpenCodeMessage,
  getModelContextWindow,
  truncateSessionTitle,
} from "@yep-anywhere/shared";
import type { ContextUsage } from "../supervisor/types.js";

/**
 * Canonical OpenCode model id as `providerID/modelID` — the form
 * `opencode models` prints and `parseOpenCodeModelSelection` requires.
 * A reload must not drop the provider prefix, or the next turn fails with
 * `OpenCode model must use provider/model format`. modelID may itself
 * contain slashes (e.g. `local-glm/Qwen/Qwen3.6-27B`); only the first
 * slash separates provider from model, so a present prefix is preserved.
 */
export function canonicalModelId(
  providerID: unknown,
  modelID: unknown,
): string | undefined {
  const mid = stringField(modelID);
  if (!mid) return undefined;
  const pid = stringField(providerID);
  if (!pid || mid.startsWith(`${pid}/`)) return mid;
  return `${pid}/${mid}`;
}

/**
 * Context-window fill from an assistant message's token counts — input plus
 * cache-read represents the prompt size carried into the next turn. Shared by
 * the entries scan (file/export paths) and the DB path's last-assistant probe.
 */
export function contextUsageFromTokens(
  tokens: OpenCodeMessage["tokens"] | undefined,
  model: string | undefined,
): ContextUsage | undefined {
  if (!tokens) return undefined;
  const inputTokens = (tokens.input ?? 0) + (tokens.cache?.read ?? 0);
  if (inputTokens === 0) return undefined;

  const contextWindowSize = getModelContextWindow(model);
  const result: ContextUsage = {
    inputTokens,
    percentage: Math.round((inputTokens / contextWindowSize) * 100),
    contextWindow: contextWindowSize,
  };
  if (tokens.output !== undefined && tokens.output > 0) {
    result.outputTokens = tokens.output;
  }
  if (tokens.cache?.read !== undefined && tokens.cache.read > 0) {
    result.cacheReadTokens = tokens.cache.read;
  }
  return result;
}

export function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function dateFromMillis(value: number | undefined): string {
  if (value !== undefined) {
    const date = new Date(value);
    if (Number.isFinite(date.getTime())) {
      return date.toISOString();
    }
  }
  return new Date(0).toISOString();
}

/**
 * Truncate title to max length.
 */
export function truncateTitle(title: string | null): string | null {
  if (!title) return null;
  return truncateSessionTitle(title) || null;
}
