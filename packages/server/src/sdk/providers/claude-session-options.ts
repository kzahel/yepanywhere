import {
  PROVIDER_SESSION_OPTION_KEYS,
  type ProviderSessionOptions,
  type ProviderSessionOptionsUpdateResult,
  resolveProviderSessionOptions,
} from "./types.js";

const PROVIDER_MANAGED_SESSION_TITLE = "Yep Anywhere Session";
const CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE";

export function getClaudeSessionLaunchOptions(
  options?: ProviderSessionOptions,
): {
  resolved: Required<ProviderSessionOptions>;
  sdk: {
    title: string | undefined;
    promptSuggestions: boolean;
    agentProgressSummaries: boolean;
  };
} {
  const resolved = resolveProviderSessionOptions(options);
  if (resolved.automaticRecaps) {
    throw new Error(
      "Claude Agent SDK does not support provider-native automatic recaps",
    );
  }
  return {
    resolved,
    sdk: {
      title: resolved.automaticTitle
        ? undefined
        : PROVIDER_MANAGED_SESSION_TITLE,
      promptSuggestions: resolved.promptSuggestions,
      agentProgressSummaries: resolved.agentProgressSummaries,
    },
  };
}

export function evaluateClaudeSessionOptionsUpdate(
  launched: Required<ProviderSessionOptions>,
  requested: ProviderSessionOptions,
): ProviderSessionOptionsUpdateResult {
  const result: ProviderSessionOptionsUpdateResult = {};
  for (const key of PROVIDER_SESSION_OPTION_KEYS) {
    const value = requested[key];
    if (value === undefined) continue;
    if (key === "automaticRecaps") {
      result[key] = {
        requested: value,
        status: value ? "unsupported" : "inactive",
        detail: "Claude Agent SDK does not emit provider-native recap turns",
      };
      continue;
    }
    result[key] = {
      requested: value,
      status: value === launched[key] ? "applied" : "restart-required",
      detail:
        value === launched[key]
          ? "The Claude session was launched with this option"
          : "Claude exposes this option only during session initialization",
    };
  }
  return result;
}

export const DEFAULT_CLAUDE_PROVIDER_GENERATION_OPTIONS =
  getClaudeSessionLaunchOptions().sdk;

export function getClaudeAutoCompactOverrideEnv(
  percent: number | undefined,
): Record<string, string> | undefined {
  if (percent === undefined) return undefined;
  if (!Number.isInteger(percent) || percent < 1 || percent > 100) {
    throw new Error(
      "Claude auto-compaction percentage must be an integer from 1 to 100",
    );
  }
  return { [CLAUDE_AUTOCOMPACT_PCT_OVERRIDE]: String(percent) };
}
