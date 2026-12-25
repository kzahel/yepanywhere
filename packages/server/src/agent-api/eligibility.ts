import type {
  ProviderName,
  StartSessionOptions,
} from "../sdk/providers/types.js";

/** Reachability qualification, separate from user opt-in and principal authority. */
export function agentApiEligible(
  provider: ProviderName,
  options: StartSessionOptions,
): boolean {
  if (
    options.sessionSandbox ||
    options.sessionSandboxOptions?.level === "project-write"
  )
    return false;
  // In its other modes, Codex runs commands in a sandbox without network.
  if (provider === "codex")
    return options.permissionMode === "bypassPermissions";
  // Local agy and pi, like Claude, run commands unsandboxed in every mode; a
  // command the mode does not allow is put to the user.
  return (
    provider === "antigravity" ||
    provider === "claude" ||
    provider === "claude-gateway" ||
    provider === "claude-ollama" ||
    provider === "pi"
  );
}
