import type {
  PromptSuggestionMode,
  ProviderName,
  RecapMode,
} from "@yep-anywhere/shared";
import type { TranslationFn } from "../i18n";
import type { PermissionMode } from "../types";

/** Names and descriptions of the values the New Session options offer. */
export interface NewSessionOptionLabels {
  mode: Record<PermissionMode, string>;
  modeDescription: Record<PermissionMode, string>;
  recapMode: Record<RecapMode, string>;
  recapAfterSecondsInline: Record<RecapMode, string>;
  promptSuggestionMode: Record<PromptSuggestionMode, string>;
  promptSuggestionModeDescription: Record<PromptSuggestionMode, string>;
  providerDescription: Record<ProviderName, string>;
}

export function getNewSessionOptionLabels(
  t: TranslationFn,
): NewSessionOptionLabels {
  return {
    mode: {
      default: t("modeDefaultLabel"),
      acceptEdits: t("modeAcceptEditsLabel"),
      plan: t("modePlanLabel"),
      bypassPermissions: t("modeBypassPermissionsLabel"),
      auto: t("modeAutoLabel"),
    },
    modeDescription: {
      default: t("modeDefaultDescription"),
      acceptEdits: t("modeAcceptEditsDescription"),
      plan: t("modePlanDescription"),
      bypassPermissions: t("modeBypassPermissionsDescription"),
      auto: t("modeAutoDescription"),
    },
    recapMode: {
      off: t("recapModeOff"),
      native: t("recapModeNative"),
      "side-session": t("recapModeSideSession"),
      fork: t("recapModeFork"),
    },
    recapAfterSecondsInline: {
      off: t("recapAfterSecondsLabel"),
      native: t("recapAfterSecondsInlineNative"),
      "side-session": t("recapAfterSecondsInlineSideSession"),
      fork: t("recapAfterSecondsInlineFork"),
    },
    promptSuggestionMode: {
      off: t("promptSuggestionModeOff"),
      native: t("promptSuggestionModeNative"),
    },
    promptSuggestionModeDescription: {
      off: t("promptSuggestionModeOffDescription"),
      native: t("promptSuggestionModeNativeDescription"),
    },
    providerDescription: {
      claude: t("newSessionProviderDescriptionClaude"),
      "claude-gateway": t("newSessionProviderDescriptionClaudeGateway"),
      "claude-ollama": t("newSessionProviderDescriptionClaudeOllama"),
      codex: t("newSessionProviderDescriptionCodex"),
      "codex-oss": t("newSessionProviderDescriptionCodexOss"),
      antigravity: t("newSessionProviderDescriptionAntigravity"),
      grok: t("newSessionProviderDescriptionGrok"),
      opencode: t("newSessionProviderDescriptionOpenCode"),
      pi: t("newSessionProviderDescriptionPi"),
      copilot: t("sessionCopilotReadOnly"),
    },
  };
}
