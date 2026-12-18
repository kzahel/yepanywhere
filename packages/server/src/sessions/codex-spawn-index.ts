import type { ProviderSqliteWorkerHost } from "../storage/provider-sqlite-worker-host.js";
import { queryCodexStateOffThread } from "./codex-thread-index.js";

/** Positive locators only. Native child headers still prove scoped parentage. */
export interface CodexSpawnLocator {
  parentId: string;
  parentPath: string;
  childId: string | null;
  childPath: string | null;
}

/** A single parent observation, invalidated by replacement or changed edges. */
export interface CodexSpawnIndexLease {
  readonly rows: readonly CodexSpawnLocator[];
  isCurrent(): Promise<boolean>;
  close(): void;
}

// Pinned rust-v0.166.0 state/sqlite.rs and state/runtime/threads.rs. Requiring
// the native parent index prevents a schema mismatch becoming a corpus scan.
const QUERY = `SELECT p.id AS parentId, p.rollout_path AS parentPath,
  e.child_thread_id AS childId, c.rollout_path AS childPath
  FROM threads AS p
  LEFT JOIN thread_spawn_edges AS e INDEXED BY idx_thread_spawn_edges_parent_status
    ON e.parent_thread_id = p.id
  LEFT JOIN threads AS c ON c.id = e.child_thread_id
  WHERE p.id = ? ORDER BY e.child_thread_id`;

/** A missing database, driver or unsupported schema returns undefined. */
export async function openCodexSpawnIndex(
  sessionsDir: string,
  parentId: string,
  databasePath?: string,
  workerHost?: ProviderSqliteWorkerHost,
): Promise<CodexSpawnIndexLease | undefined> {
  const read = () =>
    queryCodexStateOffThread<CodexSpawnLocator>(
      sessionsDir,
      QUERY,
      [parentId],
      "all",
      databasePath,
      workerHost,
    );
  const initial = await read();
  if (!initial?.value.length) return undefined;
  const version = JSON.stringify(initial.value);
  let closed = false;
  return {
    rows: initial.value,
    async isCurrent() {
      if (closed) return false;
      const current = await read();
      return (
        !closed &&
        current?.source === initial.source &&
        JSON.stringify(current.value) === version
      );
    },
    close() {
      closed = true;
    },
  };
}
