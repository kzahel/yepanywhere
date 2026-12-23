// An alias here asserts the provider tool's input schema is compatible with
// the canonical renderer it routes to. Spec:
// topics/provider-read-edit-disciplines.md § How YA maps named blocks to one
// presentation.
const TOOL_NAME_ALIASES: Record<string, string> = {
  shell_command: "Bash",
  exec_command: "Bash",
  write_stdin: "WriteStdin",
  wait: "WriteStdin", // detached code-mode cell poll; same shell presentation
  update_plan: "UpdatePlan",
  apply_patch: "Edit",
  web_search_call: "WebSearch",
  search_query: "WebSearch",
  Agent: "Task", // SDK 0.2.76+ renamed Task → Agent
  view_image: "ViewImage",
  imageView: "ViewImage",
  send_input: "send_message", // older Codex name
};

export function canonicalizeToolName(toolName: string): string {
  return (
    TOOL_NAME_ALIASES[toolName] ??
    TOOL_NAME_ALIASES[toolName.toLowerCase()] ??
    toolName
  );
}
