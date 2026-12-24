import { basename } from "node:path";

/**
 * A fixed name for a provider-owned database, for logs. A database path names
 * the user's home and can name a routed account, so it never reaches a log.
 */
export type ProviderDatabaseId =
  | "antigravity-summaries"
  | "antigravity-conversation"
  | "codex-state"
  | "codex-thread-history"
  | "opencode-db"
  | "other";

export function providerDatabaseId(request: {
  op: string;
  path?: string;
  databasePath?: string;
}): ProviderDatabaseId {
  if (
    request.op === "antigravity.latestError" ||
    request.op === "antigravity.errorRanges"
  )
    return "antigravity-conversation";
  if (request.op.startsWith("antigravity.")) return "antigravity-summaries";
  const name = basename(request.path ?? request.databasePath ?? "");
  if (/^state_\d+\.sqlite$/.test(name)) return "codex-state";
  if (/^thread_history_\d+\.sqlite$/.test(name)) return "codex-thread-history";
  if (/^opencode.*\.db$/.test(name)) return "opencode-db";
  if (name === "conversation_summaries.db") return "antigravity-summaries";
  return "other";
}
