import type { LoadedSession } from "../sessions/types.js";

/** How a session-detail request got its transcript rows. */
export type SessionDetailReadMode =
  /** A selection from the durable or in-memory Claude index. */
  | "indexed"
  /** A byte window that starts at a Codex compaction boundary. */
  | "compact-tail"
  /** A page of an append log, such as Antigravity's or Pi's. */
  | "log-window"
  /** No window: the reader returned the history whole. */
  | "full-fallback";

/**
 * A catch-up selects rows by cursor and has no page to describe, so an indexed
 * one is known by its projection rather than by `readWindow`.
 */
export function sessionDetailReadMode(
  loaded: Pick<
    LoadedSession,
    | "readWindow"
    | "projectedMessages"
    | "harnessHistorySource"
    | "harnessHistoryRows"
  >,
): SessionDetailReadMode {
  switch (loaded.readWindow?.kind) {
    case "indexed-selection":
      return "indexed";
    case "compact-tail":
    case "compact-page":
      return "compact-tail";
    case "log-page":
      return "log-window";
  }
  return loaded.projectedMessages &&
    (loaded.harnessHistorySource || loaded.harnessHistoryRows)
    ? "indexed"
    : "full-fallback";
}
