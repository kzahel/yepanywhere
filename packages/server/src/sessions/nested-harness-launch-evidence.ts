import { isAbsolute } from "node:path";
import {
  detectExplicitScopedNestedHarnessLaunch,
  detectScopedNestedHarnessLaunch,
  getCodexToolCorrelation,
  type ProviderName,
  unwrapCodexCommandExecutionShell,
} from "@yep-anywhere/shared";
import type { ContentBlock, SDKMessage } from "../sdk/types.js";

/** What one qualified Bash command says it launched. */
export interface ObservedHarnessLaunch {
  sessionId: string;
  workingDirectory: string;
  /** Set when the command names its own native profile. */
  configDirectory?: string;
}

export const isToolCallId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 1024 &&
  ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

/** The foreground command a tool input runs, if it is one. */
function foregroundCommand(input: unknown): string | undefined {
  if (
    !input ||
    typeof input !== "object" ||
    !("command" in input) ||
    typeof input.command !== "string" ||
    ("run_in_background" in input && input.run_in_background === true)
  )
    return undefined;
  return input.command;
}

/**
 * Pinned native commandExecution is a redacted shlex argv presentation.
 * Decode only unchanged, provider-tagged literal shell argv; the
 * explicit inner env binding, result and target header supply evidence.
 */
function codexShellCommand(
  message: SDKMessage,
  command: string,
): string | undefined {
  if (
    getCodexToolCorrelation(message)?.origin !== "command_execution" ||
    command.includes("[REDACTED_SECRET]")
  )
    return undefined;
  return unwrapCodexCommandExecutionShell(command) ?? undefined;
}

/** The launch a Bash tool call describes, or undefined without full evidence. */
export function observedHarnessLaunch(
  provider: ProviderName,
  message: SDKMessage,
  input: unknown,
): ObservedHarnessLaunch | undefined {
  const codex = provider === "codex";
  const presented = foregroundCommand(input);
  if (presented === undefined) return undefined;
  const command = codex ? codexShellCommand(message, presented) : presented;
  if (command === undefined) return undefined;
  const explicit = ["darwin", "linux"].includes(process.platform)
    ? detectExplicitScopedNestedHarnessLaunch(command)
    : undefined;
  const launch =
    explicit ?? (!codex ? detectScopedNestedHarnessLaunch(command) : undefined);
  if (
    !launch?.sessionId ||
    !launch.workingDirectory ||
    !isAbsolute(launch.workingDirectory) ||
    launch.workingDirectory.length > 4096
  )
    return undefined;
  return {
    sessionId: launch.sessionId,
    workingDirectory: launch.workingDirectory,
    ...(explicit ? { configDirectory: explicit.configDirectory } : {}),
  };
}

/** Whether a tool result proves its command ran to a successful end. */
export function harnessCommandSucceeded(
  provider: ProviderName,
  message: SDKMessage,
  block: ContentBlock,
): boolean {
  if (block.is_error === true) return false;
  if (provider !== "codex") return true;
  const correlation = getCodexToolCorrelation(message);
  const result = message.toolUseResult;
  return (
    correlation?.origin === "command_execution" &&
    correlation.itemId === block.tool_use_id &&
    !!result &&
    typeof result === "object" &&
    "exitCode" in result &&
    result.exitCode === 0 &&
    !("interrupted" in result && result.interrupted === true)
  );
}
