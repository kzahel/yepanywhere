/**
 * Dedicated worker thread for read-only provider-owned SQLite databases
 * (Antigravity `conversation_summaries.db`, Codex `state_5.sqlite` /
 * `thread_history_1.sqlite`, OpenCode `opencode.db`).
 *
 * Provider databases sit wherever the provider puts them (frequently on NFS
 * or another network share), where every `realpathSync`/`statSync` and SQLite
 * lock is a blocking syscall. Running those read-only queries here keeps
 * network filesystem locks and scans off the server's main event loop while
 * preserving synchronous single-snapshot and scope-verification invariants
 * inside each request.
 *
 * Plain JavaScript using only Node/Bun built-ins so it runs unchanged from
 * `src/` under Vitest/tsx and from `dist/` under Node, Bun, and Desktop
 * without a TypeScript loader in the worker.
 */

import { realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { parentPort } from "node:worker_threads";

const MAX_OPEN_HANDLES = 16;
const MAX_STATEMENTS_PER_HANDLE = 32;
const RELATIONSHIP_SNAPSHOT_ANSWERS = 64;
const ANTIGRAVITY_RELATIONSHIP_MAX_SEEDS = 256;
const ANTIGRAVITY_RELATIONSHIP_MAX_DEPTH = 32;
const ANTIGRAVITY_RELATIONSHIP_MAX_ROWS = 4_096;
const ANTIGRAVITY_RELATIONSHIP_MAX_SCAN_ROWS = 8_192;

const requireBuiltin = createRequire(import.meta.url);
let cachedDriver;
let driverLoaded = false;

function loadReadOnlyDriver() {
  if (driverLoaded) return cachedDriver;
  driverLoaded = true;
  try {
    if (process.versions.bun) {
      const { Database } = requireBuiltin("bun:sqlite");
      if (typeof Database === "function") {
        cachedDriver = (filePath) =>
          new Database(filePath, {
            create: false,
            strict: true,
            readonly: true,
          });
        return cachedDriver;
      }
    }
    const { DatabaseSync } = requireBuiltin("node:sqlite");
    if (typeof DatabaseSync === "function") {
      cachedDriver = (filePath) =>
        new DatabaseSync(filePath, { readOnly: true });
      return cachedDriver;
    }
  } catch {
    cachedDriver = undefined;
  }
  return cachedDriver;
}

/** LRU map of physical path -> cached read-only handle + statement cache. */
const handles = new Map();

function closeEntry(entry) {
  if (!entry) return;
  for (const stmt of entry.statements.values()) {
    try {
      stmt.finalize?.();
    } catch {
      // ignore
    }
  }
  entry.statements.clear();
  try {
    entry.db.close();
  } catch {
    // ignore
  }
}

function closePath(targetPath) {
  const direct = handles.get(targetPath);
  if (direct) {
    handles.delete(targetPath);
    closeEntry(direct);
  }
  for (const [key, entry] of handles) {
    if (entry.requestedPath === targetPath || key === targetPath) {
      handles.delete(key);
      closeEntry(entry);
    }
  }
}

function closeAll() {
  for (const entry of handles.values()) closeEntry(entry);
  handles.clear();
}

function statStamp(info) {
  return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
}

function getStatement(entry, sql) {
  const existing = entry.statements.get(sql);
  if (existing) {
    entry.statements.delete(sql);
    entry.statements.set(sql, existing);
    return existing;
  }
  if (entry.statements.size >= MAX_STATEMENTS_PER_HANDLE) {
    const oldest = entry.statements.entries().next().value;
    if (oldest) {
      entry.statements.delete(oldest[0]);
      try {
        oldest[1].finalize?.();
      } catch {
        // ignore
      }
    }
  }
  const stmt = entry.db.prepare(sql);
  entry.statements.set(sql, stmt);
  return stmt;
}

function openEntry(physicalPath, requestedPath, stamp, keepOpen) {
  if (keepOpen) {
    const existing = handles.get(physicalPath);
    if (existing && existing.stamp === stamp) {
      handles.delete(physicalPath);
      handles.set(physicalPath, existing);
      return { entry: existing, ephemeral: false };
    }
    if (existing) {
      handles.delete(physicalPath);
      closeEntry(existing);
    }
  }
  const openReadOnly = loadReadOnlyDriver();
  if (!openReadOnly) {
    throw new Error("SQLite is unavailable");
  }
  const db = openReadOnly(physicalPath);
  const entry = {
    db,
    stamp,
    requestedPath,
    statements: new Map(),
    cachedSchemaVersion: undefined,
    cachedColumns: undefined,
    relationshipSnapshots: { state: undefined, answers: new Map() },
  };
  if (keepOpen) {
    if (handles.size >= MAX_OPEN_HANDLES) {
      const oldest = handles.entries().next().value;
      if (oldest) {
        handles.delete(oldest[0]);
        closeEntry(oldest[1]);
      }
    }
    handles.set(physicalPath, entry);
    return { entry, ephemeral: false };
  }
  return { entry, ephemeral: true };
}

function runSingleQuery(req) {
  const keepOpen = req.keepOpen === true;
  let physicalPath = req.path;
  let before;
  if (req.verifyPath) {
    physicalPath = realpathSync(req.verifyPath);
    before = statSync(physicalPath);
    if (!before.isFile()) return { unavailable: true };
  } else {
    before = statSync(physicalPath);
    if (!before.isFile()) return { unavailable: true };
  }
  const stamp = statStamp(before);
  const { entry, ephemeral } = openEntry(
    physicalPath,
    req.path,
    stamp,
    keepOpen,
  );
  try {
    const stmt = getStatement(entry, req.sql);
    const params = req.params ?? [];
    if (req.verifyPath) {
      const currentPath = realpathSync(req.verifyPath);
      const current = statSync(physicalPath);
      if (
        currentPath !== physicalPath ||
        !current.isFile() ||
        current.dev !== before.dev ||
        current.ino !== before.ino
      ) {
        return { unavailable: true };
      }
    }
    const value =
      req.mode === "get"
        ? (stmt.get(...params) ?? undefined)
        : stmt.all(...params);
    if (req.verifyPath) {
      const currentPath = realpathSync(req.verifyPath);
      const current = statSync(physicalPath);
      if (
        currentPath !== physicalPath ||
        !current.isFile() ||
        current.dev !== before.dev ||
        current.ino !== before.ino
      ) {
        return { unavailable: true };
      }
    }
    return { unavailable: false, value, stamp };
  } finally {
    if (ephemeral) closeEntry(entry);
  }
}

function runBatchQuery(req) {
  const keepOpen = req.keepOpen !== false;
  let info;
  try {
    info = statSync(req.path);
  } catch {
    closePath(req.path);
    return { unavailable: true };
  }
  if (!info.isFile()) {
    closePath(req.path);
    return { unavailable: true };
  }
  const stamp = statStamp(info);
  let opened;
  try {
    opened = openEntry(req.path, req.path, stamp, keepOpen);
  } catch {
    return { unavailable: true };
  }
  const { entry, ephemeral } = opened;
  try {
    const results = [];
    const runSteps = () => {
      for (const step of req.steps) {
        const stmt = getStatement(entry, step.sql);
        const params = step.params ?? [];
        results.push(
          step.mode === "get"
            ? (stmt.get(...params) ?? undefined)
            : stmt.all(...params),
        );
      }
    };
    if (req.transactional) {
      entry.db.exec("BEGIN");
      try {
        runSteps();
        entry.db.exec("COMMIT");
      } catch (error) {
        try {
          entry.db.exec("ROLLBACK");
        } catch {
          // ignore
        }
        throw error;
      }
    } else {
      runSteps();
    }
    return { unavailable: false, results, stamp };
  } finally {
    if (ephemeral) closeEntry(entry);
  }
}

// ---------------------------------------------------------------------------
// Antigravity domain-atomic queries (preserving in-store symlink boundaries,
// single-transaction snapshots, and scope checks with zero intervening awaits)
// ---------------------------------------------------------------------------

function assertInStoreSync(storeDir, filePath, required) {
  let physical;
  try {
    physical = realpathSync(filePath);
  } catch (error) {
    if (!required && error?.code === "ENOENT") return undefined;
    throw error;
  }
  const expectedName = basename(filePath);
  if (dirname(physical) !== storeDir || basename(physical) !== expectedName) {
    throw new Error("Antigravity summaries database escapes its native store");
  }
  const info = statSync(physical);
  if (!info.isFile()) {
    throw new Error("Invalid Antigravity summaries database file");
  }
  return info;
}

function openAntigravityEntry(databasePath, keepOpen) {
  const storeDir = realpathSync(dirname(databasePath));
  const info = assertInStoreSync(storeDir, databasePath, true);
  const wal = assertInStoreSync(storeDir, `${databasePath}-wal`, false);
  const shm = assertInStoreSync(storeDir, `${databasePath}-shm`, false);
  const physicalPath = join(storeDir, basename(databasePath));
  const stamp = statStamp(info);
  const sidecar = (s) => (s ? statStamp(s) : "none");
  const fileStateStamp = `${stamp}|${sidecar(wal)}|${sidecar(shm)}`;
  const { entry, ephemeral } = openEntry(
    physicalPath,
    databasePath,
    stamp,
    keepOpen,
  );
  return { entry, ephemeral, fileStateStamp };
}

function readAntigravityColumns(entry) {
  const versionRow = getStatement(entry, "PRAGMA schema_version").get();
  const schemaVersion =
    typeof versionRow?.schema_version === "number"
      ? versionRow.schema_version
      : undefined;
  if (
    entry.cachedColumns &&
    schemaVersion !== undefined &&
    entry.cachedSchemaVersion === schemaVersion
  ) {
    return entry.cachedColumns;
  }
  const rows = getStatement(
    entry,
    "PRAGMA table_info(conversation_summaries)",
  ).all();
  const columns = new Set();
  for (const row of rows) {
    if (typeof row.name === "string") columns.add(row.name);
  }
  entry.cachedColumns = columns;
  entry.cachedSchemaVersion = schemaVersion;
  return columns;
}

function selectAntigravityColumns(columns) {
  const str = (column, limit) =>
    columns.has(column)
      ? `CASE WHEN length(${column}) <= ${limit} THEN ${column} ELSE NULL END AS ${column}`
      : `NULL AS ${column}`;
  const trunc = (column, limit) =>
    columns.has(column)
      ? `substr(${column}, 1, ${limit}) AS ${column}`
      : `NULL AS ${column}`;
  const raw = (column) => (columns.has(column) ? column : `NULL AS ${column}`);
  const isChild = columns.has("parent_conversation_id")
    ? "CASE WHEN parent_conversation_id IS NOT NULL AND parent_conversation_id != '' THEN 1 ELSE 0 END AS is_child"
    : "0 AS is_child";
  return [
    str("conversation_id", 1024),
    str("workspace_uris", 8192),
    trunc("title", 512),
    trunc("agent_name", 256),
    str("parent_conversation_id", 1024),
    isChild,
    raw("nesting_depth"),
    str("status", 128),
    raw("not_fully_idle"),
    raw("killed"),
    str("last_modified_time", 128),
    str("last_user_input_time", 128),
    raw("step_count"),
  ].join(", ");
}

function planUsesParentIndex(entry, childrenSql, parents, limit) {
  try {
    const plan = getStatement(entry, `EXPLAIN QUERY PLAN ${childrenSql}`).all(
      JSON.stringify(parents),
      "[]",
      limit,
    );
    const details = plan
      .map((row) => (typeof row.detail === "string" ? row.detail : ""))
      .filter(Boolean);
    const usesIndex = details.some((detail) =>
      /\bSEARCH conversation_summaries USING (?:COVERING )?INDEX\b/i.test(
        detail,
      ),
    );
    const scansTable = details.some((detail) =>
      /\bSCAN conversation_summaries\b/i.test(detail),
    );
    return usesIndex && !scansTable;
  } catch {
    return false;
  }
}

function traverseAntigravityRelationships(
  entry,
  parentIds,
  relatedIds,
  limits = {},
) {
  const columns = readAntigravityColumns(entry);
  if (!columns.has("conversation_id") || !columns.has("workspace_uris")) {
    throw new Error("Antigravity native relationship schema unavailable");
  }
  const maxSeeds = limits.maxSeeds ?? ANTIGRAVITY_RELATIONSHIP_MAX_SEEDS;
  const maxDepth = limits.maxDepth ?? ANTIGRAVITY_RELATIONSHIP_MAX_DEPTH;
  const maxRows = limits.maxRows ?? ANTIGRAVITY_RELATIONSHIP_MAX_ROWS;
  const maxScanRows =
    limits.maxScanRows ??
    Math.max(maxRows * 2, ANTIGRAVITY_RELATIONSHIP_MAX_SCAN_ROWS);
  const uniqueParents = [...new Set(parentIds)];
  const uniqueRelated = [...new Set(relatedIds)];
  let truncated = uniqueParents.length > maxSeeds;
  const boundedParents = uniqueParents.slice(0, maxSeeds);
  const hasParentIds = columns.has("parent_conversation_id");
  const selectCols = selectAntigravityColumns(columns);
  const byIdsSql = `SELECT ${selectCols} FROM conversation_summaries WHERE conversation_id IN (SELECT value FROM json_each(?)) LIMIT ?`;
  const childrenSql = `SELECT ${selectCols} FROM conversation_summaries WHERE parent_conversation_id IN (SELECT value FROM json_each(?)) AND conversation_id NOT IN (SELECT value FROM json_each(?)) LIMIT ?`;
  const allChildrenSql = `WITH bounded AS MATERIALIZED (
      SELECT ${selectCols} FROM conversation_summaries LIMIT ?
    )
    SELECT conversation_id, workspace_uris, title, agent_name, parent_conversation_id, is_child, nesting_depth, status, not_fully_idle, killed, last_modified_time, 0 AS _overflow
    FROM bounded WHERE is_child = 1
    UNION ALL
    SELECT NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, 1 AS _overflow
    WHERE (SELECT count(*) FROM bounded) > ?`;

  const visited = new Map();
  const addRows = (batch) => {
    const added = [];
    for (const row of batch) {
      if (typeof row.conversation_id !== "string" || !row.conversation_id)
        continue;
      if (visited.has(row.conversation_id)) continue;
      if (visited.size >= maxRows) {
        truncated = true;
        break;
      }
      visited.set(row.conversation_id, row);
      added.push(row.conversation_id);
    }
    return added;
  };

  const byIdsStmt = getStatement(entry, byIdsSql);
  if (boundedParents.length > 0) {
    const parents = byIdsStmt.all(JSON.stringify(boundedParents), maxRows + 1);
    if (parents.length > maxRows) truncated = true;
    addRows(parents);
  }

  if (hasParentIds && boundedParents.length > 0) {
    const hasParentIndex = planUsesParentIndex(
      entry,
      childrenSql,
      boundedParents,
      maxRows + 1,
    );
    if (hasParentIndex) {
      const childrenStmt = getStatement(entry, childrenSql);
      let frontier = [...boundedParents];
      const expandedParents = new Set();
      for (let depth = 0; frontier.length > 0 && !truncated; depth++) {
        const toExpand = frontier.filter((id) => !expandedParents.has(id));
        if (!toExpand.length) break;
        for (const id of toExpand) expandedParents.add(id);
        const remaining = maxRows - visited.size;
        const probeLimit = depth >= maxDepth ? 1 : remaining + 1;
        const batch = childrenStmt.all(
          JSON.stringify(toExpand),
          JSON.stringify([...visited.keys()]),
          probeLimit,
        );
        if (depth >= maxDepth) {
          if (batch.length > 0) truncated = true;
          break;
        }
        if (batch.length > remaining) truncated = true;
        frontier = addRows(batch);
      }
    } else {
      const allChildrenStmt = getStatement(entry, allChildrenSql);
      const scanned = allChildrenStmt.all(maxScanRows + 1, maxScanRows);
      const byParent = new Map();
      for (const { _overflow, ...row } of scanned) {
        if (_overflow === 1) {
          truncated = true;
          continue;
        }
        if (
          typeof row.parent_conversation_id !== "string" ||
          !row.parent_conversation_id
        )
          continue;
        let list = byParent.get(row.parent_conversation_id);
        if (!list) {
          list = [];
          byParent.set(row.parent_conversation_id, list);
        }
        list.push(row);
      }
      let frontier = [...boundedParents];
      const expandedParents = new Set();
      for (let depth = 0; frontier.length > 0; depth++) {
        const toExpand = frontier.filter((id) => !expandedParents.has(id));
        if (!toExpand.length) break;
        for (const id of toExpand) expandedParents.add(id);
        const nextBatch = [];
        for (const parentId of toExpand) {
          for (const child of byParent.get(parentId) ?? []) {
            if (
              typeof child.conversation_id === "string" &&
              !visited.has(child.conversation_id)
            ) {
              nextBatch.push(child);
            }
          }
        }
        if (depth >= maxDepth) {
          if (nextBatch.length > 0) truncated = true;
          break;
        }
        frontier = addRows(nextBatch);
        if (visited.size >= maxRows && nextBatch.length > frontier.length) {
          truncated = true;
          break;
        }
      }
    }
  }

  const missingRelated = uniqueRelated.filter((id) => !visited.has(id));
  if (missingRelated.length > maxSeeds) truncated = true;
  const boundedMissingRelated = missingRelated.slice(0, maxSeeds);
  if (boundedMissingRelated.length > 0 && visited.size < maxRows) {
    const remaining = maxRows - visited.size;
    const related = byIdsStmt.all(
      JSON.stringify(boundedMissingRelated),
      remaining + 1,
    );
    if (related.length > remaining) truncated = true;
    addRows(related);
  }

  if (hasParentIds && visited.size < maxRows) {
    let pendingParents = new Set();
    for (const row of visited.values()) {
      if (
        typeof row.parent_conversation_id === "string" &&
        row.parent_conversation_id &&
        !visited.has(row.parent_conversation_id)
      ) {
        pendingParents.add(row.parent_conversation_id);
      }
    }
    for (let depth = 0; pendingParents.size > 0; depth++) {
      const ids = [...pendingParents];
      pendingParents = new Set();
      const remaining = maxRows - visited.size;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const probeLimit = depth >= maxDepth ? 1 : remaining + 1;
      const batch = byIdsStmt.all(JSON.stringify(ids), probeLimit);
      if (depth >= maxDepth) {
        if (batch.length > 0) truncated = true;
        break;
      }
      if (batch.length > remaining) truncated = true;
      const added = addRows(batch);
      for (const id of added) {
        const row = visited.get(id);
        if (
          row &&
          typeof row.parent_conversation_id === "string" &&
          row.parent_conversation_id &&
          !visited.has(row.parent_conversation_id)
        ) {
          pendingParents.add(row.parent_conversation_id);
        }
      }
    }
  }

  const rows = [...visited.values()].sort((a, b) =>
    String(a.conversation_id).localeCompare(String(b.conversation_id)),
  );
  return { hasParentIds, rows, truncated };
}

function handleAntigravityReadRow(req) {
  const keepOpen = req.keepOpen === true;
  const { entry, ephemeral } = openAntigravityEntry(req.databasePath, keepOpen);
  try {
    const columns = readAntigravityColumns(entry);
    if (!columns.has("conversation_id") || !columns.has("workspace_uris")) {
      throw new Error("Antigravity summaries schema unavailable");
    }
    const sql = `SELECT ${selectAntigravityColumns(columns)} FROM conversation_summaries WHERE conversation_id = ?`;
    return getStatement(entry, sql).get(req.conversationId) ?? undefined;
  } finally {
    if (ephemeral) closeEntry(entry);
  }
}

function handleAntigravityReadAllRows(req) {
  const keepOpen = req.keepOpen === true;
  const { entry, ephemeral } = openAntigravityEntry(req.databasePath, keepOpen);
  try {
    const columns = readAntigravityColumns(entry);
    if (!columns.has("conversation_id") || !columns.has("workspace_uris")) {
      throw new Error("Antigravity summaries schema unavailable");
    }
    const sql = `SELECT ${selectAntigravityColumns(columns)} FROM conversation_summaries LIMIT ?`;
    const rawRows = getStatement(entry, sql).all(req.limit + 1);
    const complete = rawRows.length <= req.limit;
    return { rawRows: rawRows.slice(0, req.limit), complete };
  } finally {
    if (ephemeral) closeEntry(entry);
  }
}

function handleAntigravityReadRelationshipSnapshot(req) {
  if (req.expectedScopeDir) {
    let currentScope;
    try {
      currentScope = realpathSync(req.expectedScopeDir.directory);
    } catch {
      return null;
    }
    if (currentScope !== req.expectedScopeDir.scope) return null;
  }
  const keepOpen = req.keepOpen !== false;
  let opened;
  try {
    opened = openAntigravityEntry(req.databasePath, keepOpen);
  } catch (error) {
    closePath(req.databasePath);
    throw error;
  }
  const { entry, ephemeral, fileStateStamp } = opened;
  try {
    if (entry.relationshipSnapshots.state !== fileStateStamp) {
      entry.relationshipSnapshots = {
        state: fileStateStamp,
        answers: new Map(),
      };
    }
    const question = JSON.stringify([
      req.parentIds,
      req.relatedIds ?? [],
      req.limits ?? {},
    ]);
    const known = entry.relationshipSnapshots.answers.get(question);
    if (known) return known;

    let snapshot;
    entry.db.exec("BEGIN");
    try {
      snapshot = traverseAntigravityRelationships(
        entry,
        req.parentIds,
        req.relatedIds ?? [],
        req.limits ?? {},
      );
      entry.db.exec("COMMIT");
    } catch (error) {
      try {
        entry.db.exec("ROLLBACK");
      } catch {
        closePath(req.databasePath);
      }
      throw error;
    }
    if (!ephemeral && entry.relationshipSnapshots.state === fileStateStamp) {
      const { answers } = entry.relationshipSnapshots;
      if (answers.size >= RELATIONSHIP_SNAPSHOT_ANSWERS) {
        const oldest = answers.keys().next().value;
        if (oldest !== undefined) answers.delete(oldest);
      }
      answers.set(question, snapshot);
    }
    return snapshot;
  } finally {
    if (ephemeral) closeEntry(entry);
  }
}

function handleRequest(req) {
  switch (req.op) {
    case "closePath":
      closePath(req.path);
      return undefined;
    case "closeAll":
      closeAll();
      return undefined;
    case "query":
      return runSingleQuery(req);
    case "batchQuery":
      return runBatchQuery(req);
    case "antigravity.readRow":
      return handleAntigravityReadRow(req);
    case "antigravity.readAllRows":
      return handleAntigravityReadAllRows(req);
    case "antigravity.readRelationshipSnapshot":
      return handleAntigravityReadRelationshipSnapshot(req);
    default:
      throw new Error(`Unknown provider SQLite worker op: ${String(req.op)}`);
  }
}

parentPort?.on("message", (request) => {
  try {
    const result = handleRequest(request);
    if (request.id !== undefined) {
      parentPort?.postMessage({ id: request.id, ok: true, result });
    }
  } catch (error) {
    if (request.id !== undefined) {
      parentPort?.postMessage({
        id: request.id,
        ok: false,
        error: {
          message: error instanceof Error ? error.message : String(error),
          code:
            error && typeof error === "object" && "code" in error
              ? error.code
              : undefined,
        },
      });
    }
  }
});
