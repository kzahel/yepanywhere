import { taggedText, withoutTagged } from "./taggedText.js";

const LOCAL_COMMAND_CAVEAT_OPEN = "<local-command-caveat>";
const LOCAL_COMMAND_CAVEAT_CLOSE = "</local-command-caveat>";
const LOCAL_COMMAND_STDOUT_RE =
  /^\s*<local-command-stdout>([\s\S]*?)<\/local-command-stdout>\s*$/;
const ANSI_ESCAPE_RE = new RegExp(
  `${String.fromCharCode(27)}\\[[\\d;:? ]*(?:[!-/][ -/]*)?[@-~]`,
  "g",
);

export interface CommandTurn {
  /** The slash command, e.g. "/harsh-review". */
  command: string;
  /** Trailing arguments, or "" when the command took none. */
  args: string;
}

/**
 * A slash-command user turn arrives wrapped by Claude Code as
 * `<command-name>/foo</command-name><command-message>…</command-message>
 * <command-args>…</command-args>`. Extract the command and any args so a
 * display surface can render the command itself instead of the raw tags;
 * returns null for an ordinary prose turn (render that verbatim).
 */
export function parseCommandTurn(text: string): CommandTurn | null {
  const command = taggedText(text, "command-name")?.trim();
  if (!command) return null;
  const unparsed = [
    "local-command-caveat",
    "command-name",
    "command-message",
    "command-args",
  ].reduce(withoutTagged, text);
  if (unparsed.trim()) return null;
  const args = taggedText(text, "command-args")?.trim() ?? "";
  return { command, args };
}

export function formatCommandTurn(commandTurn: CommandTurn): string {
  return commandTurn.args
    ? `${commandTurn.command} ${commandTurn.args}`
    : commandTurn.command;
}

export function isLocalCommandCaveatOnly(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length >=
      LOCAL_COMMAND_CAVEAT_OPEN.length + LOCAL_COMMAND_CAVEAT_CLOSE.length &&
    trimmed.startsWith(LOCAL_COMMAND_CAVEAT_OPEN) &&
    trimmed.endsWith(LOCAL_COMMAND_CAVEAT_CLOSE)
  );
}

export function parseLocalCommandStdout(text: string): string | null {
  const match = text.match(LOCAL_COMMAND_STDOUT_RE);
  return match?.[1]?.replace(ANSI_ESCAPE_RE, "").trim() ?? null;
}

export function isCompactionLocalCommandOutput(text: string): boolean {
  const normalized = text.replace(/\s+/g, " ").trim().toLowerCase();
  return normalized === "compacted" || normalized.startsWith("compacted (");
}
