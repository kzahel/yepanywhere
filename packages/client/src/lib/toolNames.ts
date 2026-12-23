import { canonicalizeToolName } from "@yep-anywhere/shared/transcript/toolNames";

export type ExplorationKind = "read" | "search" | "list";

// Classifies read/search/list-shaped actions for explored-run grouping.
// Unlike TOOL_NAME_ALIASES, membership asserts nothing about input schema, so
// provider tool names can be classified without routing them to a canonical
// renderer. Spec: topics/provider-read-edit-disciplines.md § Exploration-kind
// classification.
const EXPLORATION_TOOL_KINDS: Record<string, ExplorationKind> = {
  read: "read",
  grep: "search",
  search: "search",
  grepsearch: "search",
  grep_search: "search",
  glob: "list",
  ls: "list",
  list: "list",
  listdir: "list",
  list_dir: "list",
  "list-dir": "list",
};

export function getExplorationKind(toolName: string): ExplorationKind | null {
  return (
    EXPLORATION_TOOL_KINDS[canonicalizeToolName(toolName).toLowerCase()] ?? null
  );
}
