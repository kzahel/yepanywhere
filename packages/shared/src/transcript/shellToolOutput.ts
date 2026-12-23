import { decodeCodeModeOutput } from "../code-mode-output.js";
import { isRecord } from "../plain-record.js";

export interface ParsedShellToolOutput {
  output: string;
  exitCode?: number;
  wallTime?: string;
  hasEnvelope: boolean;
}

/*
 * These patterns run over whole outputs, on the server's event loop too. After
 * a line start they skip only that line's own whitespace, because skipping
 * newlines as well would rescan a run of blank lines from each of them.
 */

function extractExitCode(text: string): number | undefined {
  const match = text.match(
    /(?:^|\n)[^\S\n]*(?:Error:\s*)?(?:Process exited with code|Exit code:?)\s*(-?\d+)\b/i,
  );
  if (!match?.[1]) {
    return undefined;
  }
  return Number.parseInt(match[1], 10);
}

function extractWallTime(text: string): string | undefined {
  // Codex emits both "Wall time: 0.05 seconds" and "Wall time 30.0 seconds".
  const match = text.match(
    /(?:^|\n)[^\S\n]*Wall time:?\s+([^\n]+)\s*(?:\n|$)/i,
  );
  if (!match?.[1]) {
    return undefined;
  }
  return match[1].trim();
}

/** A code-mode script that outlives its yield window detaches into a cell
 * ("Script running with cell ID N"); a later `wait` call polls that cell. */
const DETACHED_CELL_ID_RE =
  /(?:^|\n)[^\S\n]*Script\s+running\s+with\s+cell\s+ID\s+(\w+)\b/i;

export function extractDetachedCellId(text: string): string | undefined {
  return DETACHED_CELL_ID_RE.exec(text)?.[1];
}

export function parseShellToolOutput(
  text: string,
  options: { bareExitCodeIsEnvelope?: boolean } = {},
): ParsedShellToolOutput {
  const outputMatch = text.match(/(?:^|\n)[^\S\n]*Output:\s*\n([\s\S]*)$/i);
  const bareExitCodeMatch = options.bareExitCodeIsEnvelope
    ? text.match(
        /^\s*(?:Error:\s*)?(?:Process exited with code|Exit code:?)\s*(-?\d+)\b[^\n]*(?:\n|$)/i,
      )
    : null;
  const hasEnvelope = !!outputMatch || !!bareExitCodeMatch;
  const output = (
    outputMatch?.[1] ??
    (bareExitCodeMatch ? text.slice(bareExitCodeMatch[0].length) : text)
  ).trimEnd();
  const exitCode = outputMatch
    ? extractExitCode(text)
    : bareExitCodeMatch?.[1]
      ? Number.parseInt(bareExitCodeMatch[1], 10)
      : undefined;

  return {
    output,
    exitCode,
    wallTime: extractWallTime(text),
    hasEnvelope,
  };
}

/**
 * Normalized command-execution metadata carried on structured tool results
 * (spec: topics/provider-output-contract.md § Command execution metadata).
 */
export interface CommandResultMeta {
  exitCode?: number;
  durationSeconds?: number;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/**
 * Read command metadata from a structured tool result, accepting both the
 * normalized fields (exitCode, durationSeconds) and raw provider fields a
 * normalization pass-through retains (exit_code, wall_time_seconds).
 */
export function getCommandResultMeta(structured: unknown): CommandResultMeta {
  if (!structured || typeof structured !== "object") {
    return {};
  }
  const record = structured as Record<string, unknown>;
  const exitCode = finiteNumber(record.exitCode ?? record.exit_code);
  const durationSeconds = finiteNumber(
    record.durationSeconds ?? record.wall_time_seconds,
  );
  return {
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
  };
}

/** Compact human duration: "0.3s", "12.5s", "2m14s", "1h5m". */
export function formatCommandDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return "";
  }
  if (seconds < 60) {
    const rounded = Math.round(seconds * 10) / 10;
    return `${rounded}s`;
  }
  if (seconds < 60 * 60) {
    const minutes = Math.floor(seconds / 60);
    const remainder = Math.round(seconds - minutes * 60);
    if (remainder >= 60) {
      return `${minutes + 1}m`;
    }
    return remainder > 0 ? `${minutes}m${remainder}s` : `${minutes}m`;
  }
  const hours = Math.floor(seconds / (60 * 60));
  const minutes = Math.round((seconds - hours * 60 * 60) / 60);
  if (minutes >= 60) {
    return `${hours + 1}h`;
  }
  return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
}

/**
 * Text a shell command or poll result displays: the decoded code-mode parts
 * when the result is an execution envelope, otherwise the result's own
 * command output. Combined stdout/stderr matters here because the wait
 * timeout below arrives on stderr.
 */
export function shellResultText(result: unknown): string {
  const decoded = decodeCodeModeOutput(result);
  if (decoded)
    return decoded.parts
      .filter((part) => part.kind !== "script-status")
      .map((part) => part.text)
      .join("\n");
  if (typeof result === "string") return result;

  if (isRecord(result)) {
    // Normalized command results carry the text under content/stdout+stderr;
    // unified-exec chunk records carry it under output.
    if (typeof result.content === "string") return result.content;
    const stdout = typeof result.stdout === "string" ? result.stdout : "";
    const stderr = typeof result.stderr === "string" ? result.stderr : "";
    if (stdout || stderr) return [stdout, stderr].filter(Boolean).join("\n");
    if (typeof result.output === "string") return result.output;
  }

  if (result === null || result === undefined) return "";
  if (typeof result === "number" || typeof result === "boolean")
    return String(result);
  return JSON.stringify(result, null, 2);
}
