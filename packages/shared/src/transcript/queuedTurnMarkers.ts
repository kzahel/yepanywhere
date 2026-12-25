/**
 * Server-injected queued-turn markers that are not part of the user's typed
 * text: a leading compose-time staleness anchor `(Ns ago)` / `(Ms later)`
 * (optionally preceded by a `---` rule, optionally carrying a
 * `had seen: "…"` needle) and the experimental leading/trailing
 * `[sent <ISO>]` turn timestamp (YEP_TURN_TIMESTAMPS). Strip them for
 * display, reminder counts, search indexing, and queued-chip reconciliation; provider-bound
 * text keeps them (topics/compose-time-context-anchors.md).
 */
const QUEUED_TURN_TIME_MARKER =
  /^(?:-{2,}\s*)?\((?:\d+\w* (?:ago|later)(?:, had seen: "[^"\n]*")?|had seen: "[^"\n]*")\)\s*/;

const TURN_TIMESTAMP_LEADING = /^\[sent [^\]\n]+\]\s*/;
const TURN_TIMESTAMP_TRAILING = /\s*\[sent [^\]\n]+\]\s*$/;

/**
 * What the server puts between messages it delivers as one input: its rule,
 * then the next message's own leading markers.
 */
const QUEUED_TURN_JOIN =
  /(?:\n\s*(?:-{8}|\(\d+s (?:ago|later)(?:, had seen: "[^"\n]*")?\)|\(had seen: "[^"\n]*"\)|\[sent [^\]\n]+\]))+\s*$/;

/** Strip that join from the end of a message that another one followed. */
export function stripQueuedTurnJoin(text: string): string {
  return text.replace(QUEUED_TURN_JOIN, "");
}

export function stripQueuedTurnMarkers(text: string): string {
  return text
    .replace(QUEUED_TURN_TIME_MARKER, "")
    .replace(TURN_TIMESTAMP_LEADING, "")
    .replace(TURN_TIMESTAMP_TRAILING, "");
}
