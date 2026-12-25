import type { AgentProvider } from "../sdk/providers/types.js";
import type { PromptSuggestionMode } from "@yep-anywhere/shared";

/** The suggestion mode a launch runs with; anything unsupported is off. */
export function resolvePromptSuggestionMode(
  requestedMode: PromptSuggestionMode | undefined,
  provider: Pick<AgentProvider, "supportsNativePromptSuggestions">,
): PromptSuggestionMode {
  if (requestedMode === "off") {
    return "off";
  }
  if (provider.supportsNativePromptSuggestions === true) {
    return "native";
  }
  return "off";
}
