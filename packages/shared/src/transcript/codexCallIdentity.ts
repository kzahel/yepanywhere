import nacl from "tweetnacl";
import {
  getCodexToolCorrelation,
  unwrapCodexCommandExecutionShell,
  type CodexToolCorrelationOrigin,
} from "../codex-tool-correlation.js";
import { asRecord } from "../plain-record.js";
import type { ContentBlock } from "./message.js";
import { trimmedInputFacts } from "./trimFacts.js";

/**
 * Presentation data the server adds to an input after normalization. Only one
 * of two copies may have it, and trimming happens before it is added.
 */
const PRESENTATION_FIELDS = new Set([
  "_diffHtml",
  "_highlightedContentHtml",
  "_highlightedLanguage",
  "_highlightedTruncated",
  "_projectPathLinks",
  "_renderedHtml",
  "_renderedMarkdownHtml",
  "_structuredPatch",
]);

/**
 * One text per JSON value, equal for the value the server holds and the value
 * a client received: absent fields and key order are not part of it.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (!value || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record)
    .filter((key) => record[key] !== undefined && !PRESENTATION_FIELDS.has(key))
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${fields.join(",")}}`;
}

const BASH_INPUTS = new Set([
  "command",
  "cmd",
  "cwd",
  "workdir",
  "yield_time_ms",
  "max_output_tokens",
]);

/** Both spellings of a field, when they do not contradict each other. */
function agreedText(left: unknown, right: unknown): string | undefined {
  const value = left ?? right;
  return typeof value === "string" && (right === undefined || right === value)
    ? value
    : undefined;
}

function bashInput(
  input: Record<string, unknown>,
  origin: CodexToolCorrelationOrigin,
): Record<string, unknown> | null {
  if (
    Object.keys(input).some(
      (key) => !BASH_INPUTS.has(key) && !PRESENTATION_FIELDS.has(key),
    )
  )
    return null;
  const command = agreedText(input.command, input.cmd);
  const cwd = agreedText(input.cwd, input.workdir);
  if (command === undefined || !cwd) return null;
  for (const limit of [input.yield_time_ms, input.max_output_tokens])
    if (limit !== undefined && !(Number.isInteger(limit) && Number(limit) >= 0))
      return null;
  // Only the live native item carries the provider-added shell wrapper.
  // Preserve an explicit shell invocation in the durable user command.
  return {
    command:
      origin === "command_execution"
        ? (unwrapCodexCommandExecutionShell(command) ?? command)
        : command,
    cwd,
  };
}

function identityText(
  block: ContentBlock,
  origin: CodexToolCorrelationOrigin,
): string | null {
  if (typeof block.name !== "string") return null;
  const input = asRecord(block.input);
  let compared: unknown = block.input;
  if (block.name === "Bash") {
    compared = (input && bashInput(input, origin)) ?? block.input;
  } else if (block.name === "ViewImage") {
    if (typeof input?.path !== "string") return null;
    // Codex's live imageView omits outer-only view options such as detail.
    compared = { path: input.path };
  } else if (block.name === "Edit" && typeof input?._rawPatch === "string") {
    // The server reads `file_path` out of the patch when it renders the diff.
    compared = { _rawPatch: input._rawPatch };
  }
  return canonicalJson([block.name, compared, block._displayActions]);
}

/** What makes two copies of a Codex tool call the same call. */
export interface CodexCallIdentity {
  /** The compared input itself, absent when it was trimmed. */
  text?: string;
  digest?: string;
}

/**
 * The identity of a correlated Codex `tool_use` block, or null when it has
 * none. A shortened input carries the digest of its complete form.
 */
export function codexCallIdentity(
  message: object,
  block: ContentBlock,
): CodexCallIdentity | null {
  const correlation = getCodexToolCorrelation(message);
  if (!correlation || block.type !== "tool_use") return null;
  const digest = trimmedInputFacts(message, block)?.codexCall;
  if (digest !== undefined) return { digest };
  const text = identityText(block, correlation.origin);
  return text === null ? null : { text };
}

/** SHA-512 cut to 128 bits. Computed once, and only against a trimmed copy. */
export function codexCallDigest(identity: CodexCallIdentity): string {
  identity.digest ??= Array.from(
    nacl.hash(new TextEncoder().encode(identity.text ?? "")).subarray(0, 16),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  return identity.digest;
}

/**
 * Whether two copies, live or saved, whole or trimmed, have the same complete
 * input. Repeated identical calls match too: the caller still pairs one to one
 * within a turn.
 *
 * Presentation fields never count here. The client's rule for two whole copies
 * counts them, so it asks this only when one of the two was trimmed.
 */
export function isSameCodexCall(
  left: CodexCallIdentity,
  right: CodexCallIdentity,
): boolean {
  return left.text !== undefined && right.text !== undefined
    ? left.text === right.text
    : codexCallDigest(left) === codexCallDigest(right);
}
