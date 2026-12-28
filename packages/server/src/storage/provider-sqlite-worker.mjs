/**
 * Dedicated worker thread for reading provider-owned SQLite databases
 * (Antigravity summaries and conversation databases, Codex `state_5.sqlite` /
 * `thread_history_1.sqlite`, OpenCode `opencode.db`).
 *
 * Provider databases sit wherever the provider puts them (frequently on NFS
 * or another network share), where every `realpathSync`/`statSync` and SQLite
 * lock is a blocking syscall. Running those read-only queries here keeps
 * network filesystem locks and scans off the server's main event loop while
 * preserving synchronous single-snapshot and scope-verification invariants
 * inside each request.
 *
 * The one write is `codex.seedThreadIndex`, into a boot home YA made.
 *
 * Plain JavaScript using only Node/Bun built-ins so it runs unchanged from
 * `src/` under Vitest/tsx and from `dist/` under Node, Bun, and Desktop
 * without a TypeScript loader in the worker.
 */

import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort } from "node:worker_threads";
import { seedCodexThreadIndex } from "./codex-thread-index-seed.mjs";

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
      const { Database, constants } = requireBuiltin("bun:sqlite");
      if (typeof Database === "function") {
        // Bun treats a file: URI as a literal filename without SQLITE_OPEN_URI.
        // Enable URI parsing only for the worker-built immutable target.
        cachedDriver = (filePath, immutable) =>
          new Database(
            filePath,
            immutable
              ? constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI
              : { create: false, strict: true, readonly: true },
          );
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

function openWritable(filePath) {
  if (process.versions.bun) {
    const { Database } = requireBuiltin("bun:sqlite");
    return new Database(filePath, {
      create: false,
      strict: true,
      readwrite: true,
    });
  }
  const { DatabaseSync } = requireBuiltin("node:sqlite");
  return new DatabaseSync(filePath);
}

function handleCodexSeedThreadIndex(req) {
  const openReadOnly = loadReadOnlyDriver();
  if (!openReadOnly) throw new Error("SQLite is unavailable");
  return seedCodexThreadIndex(req, { openReadOnly, openWritable });
}

/** LRU map of physical path -> cached read-only handle + statement cache. */
const handles = new Map();
// PRAGMA data_version is comparable only within one SQLite connection.
// A new worker starts its own counter, even when reading the same files.
const workerToken = randomUUID();
let nextOpenId = 0;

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

function entryFileIdentity(info) {
  if (!info) return undefined;
  return {
    dev: info.dev,
    ino: info.ino,
    birthtimeMs: info.birthtimeMs > 0 ? info.birthtimeMs : 0,
    size: info.size,
  };
}

function canReuseEntry(existing, info, stamp, immutable) {
  if (existing.immutable !== immutable) return false;
  if (existing.stamp === stamp) return true;
  if (immutable) return false;
  if (!info || !existing.file) return false;
  // Filesystems without stable inode numbers fall back to exact stat stamps.
  if (info.ino === 0 || existing.file.ino === 0) return false;
  if (existing.file.dev !== info.dev || existing.file.ino !== info.ino) {
    return false;
  }
  const birthtimeMs = info.birthtimeMs > 0 ? info.birthtimeMs : 0;
  if (existing.file.birthtimeMs !== birthtimeMs) {
    return false;
  }
  // In-place WAL checkpoints keep or grow the .db file; a shrink signals
  // truncation or replacement and forces a cold reopen.
  return info.size >= existing.file.size;
}

function openEntry(
  physicalPath,
  requestedPath,
  stamp,
  keepOpen,
  immutable = false,
  info = undefined,
) {
  if (keepOpen) {
    const existing = handles.get(physicalPath);
    if (existing && canReuseEntry(existing, info, stamp, immutable)) {
      existing.stamp = stamp;
      if (info) existing.file = entryFileIdentity(info);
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
  const db = openReadOnly(
    immutable
      ? `${pathToFileURL(physicalPath).href}?immutable=1`
      : physicalPath,
    immutable,
  );
  const entry = {
    openId: `${workerToken}:${++nextOpenId}`,
    db,
    stamp,
    file: entryFileIdentity(info),
    immutable,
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
    false,
    before,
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
    const source = req.verifyPath
      ? JSON.stringify([physicalPath, before.dev, before.ino])
      : undefined;
    return { unavailable: false, value, stamp, source };
  } finally {
    if (ephemeral) closeEntry(entry);
  }
}

function runBatchQuery(req) {
  const keepOpen = req.keepOpen !== false;
  let info;
  try {
    info = statSync(req.path);
  } catch (error) {
    closePath(req.path);
    // Only an absent store is an ordinary answer; any other failure is one.
    if (error?.code !== "ENOENT") throw error;
    return { unavailable: true };
  }
  if (!info.isFile()) {
    closePath(req.path);
    return { unavailable: true };
  }
  const stamp = statStamp(info);
  const { entry, ephemeral } = openEntry(
    req.path,
    req.path,
    stamp,
    keepOpen,
    false,
    info,
  );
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
          if (!ephemeral) closePath(req.path);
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
    throw new Error("Antigravity database escapes its native store");
  }
  const info = statSync(physical);
  if (!info.isFile()) {
    throw new Error("Invalid Antigravity database file");
  }
  return info;
}

function openAntigravityEntry(databasePath, keepOpen) {
  try {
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
      false,
      info,
    );
    return { entry, ephemeral, fileStateStamp };
  } catch (error) {
    if (keepOpen) closePath(databasePath);
    throw error;
  }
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

/** Rows one bounded traversal admits, and the first bound that cut it. */
function createRelationshipVisit(limits) {
  const maxRows = limits.maxRows ?? ANTIGRAVITY_RELATIONSHIP_MAX_ROWS;
  const limitOf = {
    seeds: limits.maxSeeds ?? ANTIGRAVITY_RELATIONSHIP_MAX_SEEDS,
    depth: limits.maxDepth ?? ANTIGRAVITY_RELATIONSHIP_MAX_DEPTH,
    rows: maxRows,
    scan_rows:
      limits.maxScanRows ??
      Math.max(maxRows * 2, ANTIGRAVITY_RELATIONSHIP_MAX_SCAN_ROWS),
  };
  const visited = new Map();
  const visit = {
    limitOf,
    visited,
    // The first bound to leave something out; later ones follow from it.
    truncatedBy: undefined,
    truncate(bound) {
      visit.truncatedBy ??= { bound, limit: limitOf[bound] };
    },
    addRows(batch) {
      const added = [];
      for (const row of batch) {
        if (typeof row.conversation_id !== "string" || !row.conversation_id)
          continue;
        if (visited.has(row.conversation_id)) continue;
        if (visited.size >= maxRows) {
          visit.truncate("rows");
          break;
        }
        visited.set(row.conversation_id, row);
        added.push(row.conversation_id);
      }
      return added;
    },
  };
  return visit;
}

function antigravityRelationshipSql(columns) {
  const selectCols = selectAntigravityColumns(columns);
  return {
    byIds: `SELECT ${selectCols} FROM conversation_summaries WHERE conversation_id IN (SELECT value FROM json_each(?)) LIMIT ?`,
    children: `SELECT ${selectCols} FROM conversation_summaries WHERE parent_conversation_id IN (SELECT value FROM json_each(?)) AND conversation_id NOT IN (SELECT value FROM json_each(?)) LIMIT ?`,
    allChildren: `WITH bounded AS MATERIALIZED (
      SELECT ${selectCols} FROM conversation_summaries LIMIT ?
    )
    SELECT conversation_id, workspace_uris, title, agent_name, parent_conversation_id, is_child, nesting_depth, status, not_fully_idle, killed, last_modified_time, 0 AS _overflow
    FROM bounded WHERE is_child = 1
    UNION ALL
    SELECT NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, 1 AS _overflow
    WHERE (SELECT count(*) FROM bounded) > ?`,
  };
}

/** The ids of `frontier` not expanded before, now marked as expanded. */
function takeUnexpanded(frontier, expandedParents) {
  const toExpand = frontier.filter((id) => !expandedParents.has(id));
  for (const id of toExpand) expandedParents.add(id);
  return toExpand;
}

function addIndexedDescendants(visit, childrenStmt, parents) {
  const { limitOf, visited } = visit;
  let frontier = [...parents];
  const expandedParents = new Set();
  for (let depth = 0; frontier.length > 0 && !visit.truncatedBy; depth++) {
    const toExpand = takeUnexpanded(frontier, expandedParents);
    if (!toExpand.length) break;
    const remaining = limitOf.rows - visited.size;
    const probeLimit = depth >= limitOf.depth ? 1 : remaining + 1;
    const batch = childrenStmt.all(
      JSON.stringify(toExpand),
      JSON.stringify([...visited.keys()]),
      probeLimit,
    );
    if (depth >= limitOf.depth) {
      if (batch.length > 0) visit.truncate("depth");
      break;
    }
    if (batch.length > remaining) visit.truncate("rows");
    frontier = visit.addRows(batch);
  }
}

function groupScannedChildren(visit, scanned) {
  const byParent = new Map();
  for (const { _overflow, ...row } of scanned) {
    if (_overflow === 1) {
      visit.truncate("scan_rows");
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
  return byParent;
}

function addScannedDescendants(visit, byParent, parents) {
  const { limitOf, visited } = visit;
  let frontier = [...parents];
  const expandedParents = new Set();
  for (let depth = 0; frontier.length > 0; depth++) {
    const toExpand = takeUnexpanded(frontier, expandedParents);
    if (!toExpand.length) break;
    const nextBatch = toExpand
      .flatMap((parentId) => byParent.get(parentId) ?? [])
      .filter(
        (child) =>
          typeof child.conversation_id === "string" &&
          !visited.has(child.conversation_id),
      );
    if (depth >= limitOf.depth) {
      if (nextBatch.length > 0) visit.truncate("depth");
      break;
    }
    frontier = visit.addRows(nextBatch);
    if (visited.size >= limitOf.rows && nextBatch.length > frontier.length) {
      visit.truncate("rows");
      break;
    }
  }
}

function addRelatedRows(visit, byIdsStmt, relatedIds) {
  const { limitOf, visited } = visit;
  const missing = relatedIds.filter((id) => !visited.has(id));
  if (missing.length > limitOf.seeds) visit.truncate("seeds");
  const bounded = missing.slice(0, limitOf.seeds);
  if (bounded.length === 0 || visited.size >= limitOf.rows) return;
  const remaining = limitOf.rows - visited.size;
  const related = byIdsStmt.all(JSON.stringify(bounded), remaining + 1);
  if (related.length > remaining) visit.truncate("rows");
  visit.addRows(related);
}

/** Parents that `rows` name and the traversal has not admitted. */
function unvisitedParents(visited, rows) {
  const parents = new Set();
  for (const row of rows) {
    if (
      typeof row.parent_conversation_id === "string" &&
      row.parent_conversation_id &&
      !visited.has(row.parent_conversation_id)
    ) {
      parents.add(row.parent_conversation_id);
    }
  }
  return parents;
}

function addAncestors(visit, byIdsStmt) {
  const { limitOf, visited } = visit;
  if (visited.size >= limitOf.rows) return;
  let pendingParents = unvisitedParents(visited, visited.values());
  for (let depth = 0; pendingParents.size > 0; depth++) {
    const remaining = limitOf.rows - visited.size;
    if (remaining <= 0) {
      visit.truncate("rows");
      break;
    }
    const probeLimit = depth >= limitOf.depth ? 1 : remaining + 1;
    const batch = byIdsStmt.all(
      JSON.stringify([...pendingParents]),
      probeLimit,
    );
    if (depth >= limitOf.depth) {
      if (batch.length > 0) visit.truncate("depth");
      break;
    }
    if (batch.length > remaining) visit.truncate("rows");
    const added = visit.addRows(batch);
    pendingParents = unvisitedParents(
      visited,
      added.map((id) => visited.get(id)),
    );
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
  const visit = createRelationshipVisit(limits);
  const { limitOf, visited } = visit;
  const uniqueParents = [...new Set(parentIds)];
  if (uniqueParents.length > limitOf.seeds) visit.truncate("seeds");
  const boundedParents = uniqueParents.slice(0, limitOf.seeds);
  const hasParentIds = columns.has("parent_conversation_id");
  const sql = antigravityRelationshipSql(columns);

  const byIdsStmt = getStatement(entry, sql.byIds);
  if (boundedParents.length > 0) {
    const parents = byIdsStmt.all(
      JSON.stringify(boundedParents),
      limitOf.rows + 1,
    );
    if (parents.length > limitOf.rows) visit.truncate("rows");
    visit.addRows(parents);
  }

  if (hasParentIds && boundedParents.length > 0) {
    if (
      planUsesParentIndex(entry, sql.children, boundedParents, limitOf.rows + 1)
    ) {
      const childrenStmt = getStatement(entry, sql.children);
      addIndexedDescendants(visit, childrenStmt, boundedParents);
    } else {
      const scanned = getStatement(entry, sql.allChildren).all(
        limitOf.scan_rows + 1,
        limitOf.scan_rows,
      );
      const byParent = groupScannedChildren(visit, scanned);
      addScannedDescendants(visit, byParent, boundedParents);
    }
  }

  addRelatedRows(visit, byIdsStmt, [...new Set(relatedIds)]);
  if (hasParentIds) addAncestors(visit, byIdsStmt);

  const rows = [...visited.values()].sort((a, b) =>
    String(a.conversation_id).localeCompare(String(b.conversation_id)),
  );
  return {
    hasParentIds,
    rows,
    truncated: visit.truncatedBy !== undefined,
    truncatedBy: visit.truncatedBy,
  };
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
  } catch (error) {
    if (!ephemeral) closePath(req.databasePath);
    throw error;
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
  } catch (error) {
    if (!ephemeral) closePath(req.databasePath);
    throw error;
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
  const { entry, ephemeral, fileStateStamp } = openAntigravityEntry(
    req.databasePath,
    keepOpen,
  );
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

function readChildStatuses(entry, columns, childIds) {
  if (!columns.has("conversation_id")) return undefined;
  const parentCol = columns.has("parent_conversation_id")
    ? "CASE WHEN length(parent_conversation_id) <= 256 THEN parent_conversation_id ELSE NULL END AS parent_conversation_id"
    : "NULL AS parent_conversation_id";
  const statusCol = columns.has("status")
    ? "CASE WHEN length(status) <= 128 THEN status ELSE NULL END AS status"
    : "NULL AS status";
  const idleCol = columns.has("not_fully_idle")
    ? "not_fully_idle"
    : "0 AS not_fully_idle";
  const killedCol = columns.has("killed") ? "killed" : "0 AS killed";
  const modifiedCol = columns.has("last_modified_time")
    ? "substr(last_modified_time, 1, 128) AS last_modified_time"
    : "NULL AS last_modified_time";
  const sql = `SELECT conversation_id, ${parentCol}, ${statusCol}, ${idleCol}, ${killedCol}, ${modifiedCol}
        FROM conversation_summaries
        WHERE conversation_id IN (SELECT value FROM json_each(?))`;

  return getStatement(entry, sql).all(JSON.stringify([...new Set(childIds)]));
}

function planUsesActiveChildrenIndex(entry, indexedSql, parentId, limit) {
  try {
    const plan = getStatement(entry, `EXPLAIN QUERY PLAN ${indexedSql}`).all(
      parentId,
      limit,
    );
    const details = plan
      .map((row) => (typeof row.detail === "string" ? row.detail : ""))
      .filter(Boolean);
    // Require an index search that explicitly constrains `parent_conversation_id=`
    // so a status-only or other-column index cannot bypass the unindexed scan cap.
    const usesParentIndex = details.some((detail) =>
      /\bSEARCH conversation_summaries USING (?:COVERING )?INDEX\b[^(\n]*\([^)\n]*\bparent_conversation_id\s*=/i.test(
        detail,
      ),
    );
    const scansTable = details.some((detail) =>
      /\bSCAN conversation_summaries\b/i.test(detail),
    );
    return usesParentIndex && !scansTable;
  } catch {
    return false;
  }
}

function readActiveDirectChildren(entry, stamp, parentId, options) {
  const {
    limit = 64,
    maxScanRows = ANTIGRAVITY_RELATIONSHIP_MAX_SCAN_ROWS,
    afterRowId = 0,
  } = options;
  const version = getStatement(entry, "PRAGMA data_version").get()
    ?.data_version;
  const versionKey = `${stamp}#${entry.openId}:${version}`;
  if (options.knownCompletedVersion === versionKey)
    return { versionKey, skippedUnchanged: true };
  const columns = readAntigravityColumns(entry);
  if (!columns.has("conversation_id") || !columns.has("parent_conversation_id"))
    return undefined;
  const titleCol = columns.has("title")
    ? "CASE WHEN length(title) <= 512 THEN title ELSE substr(title, 1, 512) END AS title"
    : "NULL AS title";
  const agentCol = columns.has("agent_name")
    ? "CASE WHEN length(agent_name) <= 128 THEN agent_name ELSE NULL END AS agent_name"
    : "NULL AS agent_name";
  const statusCol = columns.has("status")
    ? "CASE WHEN length(status) <= 128 THEN status ELSE NULL END AS status"
    : "NULL AS status";
  const idleCol = columns.has("not_fully_idle")
    ? "not_fully_idle"
    : "0 AS not_fully_idle";
  const killedCol = columns.has("killed") ? "killed" : "0 AS killed";
  const runningPredicate = columns.has("status")
    ? columns.has("not_fully_idle")
      ? "(status = 'CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle = 1)"
      : "status = 'CASCADE_RUN_STATUS_RUNNING'"
    : columns.has("not_fully_idle")
      ? "not_fully_idle = 1"
      : "0";
  const alivePredicate = columns.has("killed")
    ? "(killed IS NULL OR killed = 0)"
    : "1";
  const indexedSql = `SELECT conversation_id, ${titleCol}, ${agentCol}, ${statusCol}, ${idleCol}, ${killedCol}
        FROM conversation_summaries
        WHERE parent_conversation_id = ?
          AND ${alivePredicate}
          AND ${runningPredicate}
        ORDER BY conversation_id ASC
        LIMIT ?`;

  if (planUsesActiveChildrenIndex(entry, indexedSql, parentId, limit)) {
    return {
      versionKey,
      rows: getStatement(entry, indexedSql).all(parentId, limit),
    };
  }
  // Bound source rows examined per probe using a rowid cursor so
  // unindexed schemas neither scan an unbounded table nor permanently
  // miss running children past `maxScanRows`.
  const boundedSql = `WITH bounded AS MATERIALIZED (
          SELECT rowid AS _rowid, conversation_id, parent_conversation_id, ${titleCol}, ${agentCol}, ${statusCol}, ${idleCol}, ${killedCol}
          FROM conversation_summaries
          WHERE rowid > ?
          ORDER BY rowid ASC
          LIMIT ?
        )
        SELECT conversation_id, title, agent_name, status, not_fully_idle, killed, 0 AS _is_meta, 0 AS _has_more, 0 AS _last_rowid
        FROM (
          SELECT conversation_id, title, agent_name, status, not_fully_idle, killed
          FROM bounded
          WHERE parent_conversation_id = ?
            AND ${alivePredicate}
            AND ${runningPredicate}
          ORDER BY conversation_id ASC
          LIMIT ?
        )
        UNION ALL
        SELECT
          NULL, NULL, NULL, NULL, 0, 0,
          1 AS _is_meta,
          CASE
            WHEN (SELECT COUNT(*) FROM bounded) = ?
              AND EXISTS (SELECT 1 FROM conversation_summaries WHERE rowid > (SELECT MAX(_rowid) FROM bounded))
            THEN 1 ELSE 0
          END AS _has_more,
          COALESCE((SELECT MAX(_rowid) FROM bounded), 0) AS _last_rowid`;

  const rows = getStatement(entry, boundedSql).all(
    afterRowId,
    maxScanRows,
    parentId,
    limit,
    maxScanRows,
  );
  const meta = rows.pop();
  const nextCursorRowId =
    meta?._is_meta === 1 &&
    meta._has_more === 1 &&
    meta._last_rowid > afterRowId
      ? meta._last_rowid
      : undefined;
  return { versionKey, rows, nextCursorRowId };
}

function handleTrackerRead(req) {
  const { entry, fileStateStamp } = openAntigravityEntry(
    req.databasePath,
    true,
  );
  if (req.op === "antigravity.readActiveDirectChildren") {
    return readActiveDirectChildren(
      entry,
      fileStateStamp,
      req.parentId,
      req.options,
    );
  }
  const columns = readAntigravityColumns(entry);
  if (req.op === "antigravity.readChildStatuses") {
    return readChildStatuses(entry, columns, req.childIds);
  }
  return (
    columns.has("status") &&
    columns.has("not_fully_idle") &&
    columns.has("last_modified_time")
  );
}

const STEP_TYPE_ERROR_MESSAGE = 17;
const MAX_STEP_PAYLOAD_BYTES = 1024 * 1024;
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_ERROR_STRING_BYTES = 8 * 1024;

/** Reasonable UTC epoch bounds (2000-01-01 to 2100-01-01) for protobuf Timestamps. */
const MIN_TIMESTAMP_SECONDS = 946_684_800;
const MAX_TIMESTAMP_SECONDS = 4_102_444_800;

function readVarint(bytes, offset, end) {
  let value = 0n;
  let shift = 0n;
  let pos = offset;
  for (let i = 0; i < 10; i++) {
    if (pos >= end) return undefined;
    const byte = bytes[pos++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7n;
  }
  return undefined;
}

function walkProtobufFields(bytes, start, end, visit) {
  let pos = start;
  while (pos < end) {
    const tag = readVarint(bytes, pos, end);
    if (!tag) return;
    pos = tag.next;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (!Number.isSafeInteger(fieldNumber) || fieldNumber <= 0) return;
    if (wireType === 0) {
      const value = readVarint(bytes, pos, end);
      if (!value) return;
      pos = value.next;
      visit(fieldNumber, 0, value.value);
    } else if (wireType === 1) {
      if (pos + 8 > end) return;
      pos += 8;
    } else if (wireType === 2) {
      const len = readVarint(bytes, pos, end);
      if (!len || len.value > BigInt(end - len.next)) return;
      const byteLen = Number(len.value);
      pos = len.next;
      visit(fieldNumber, 2, bytes.subarray(pos, pos + byteLen));
      pos += byteLen;
    } else if (wireType === 5) {
      if (pos + 4 > end) return;
      pos += 4;
    } else {
      return;
    }
  }
}

function toSafeInt(value) {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(value);
}

function decodeUtf8Bounded(bytes) {
  if (bytes.byteLength === 0) return undefined;
  let end = bytes.byteLength;
  if (end > MAX_ERROR_STRING_BYTES) {
    end = MAX_ERROR_STRING_BYTES;
    // Back out of any multi-byte UTF-8 sequence straddling the byte limit.
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  }
  if (end === 0) return undefined;
  const slice = end < bytes.byteLength ? bytes.subarray(0, end) : bytes;
  const text = Buffer.from(
    slice.buffer,
    slice.byteOffset,
    slice.byteLength,
  ).toString("utf8");
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function decodeProtobufTimestamp(bytes) {
  let seconds;
  let nanos = 0;
  walkProtobufFields(bytes, 0, bytes.byteLength, (field, wireType, value) => {
    if (wireType !== 0 || typeof value !== "bigint") return;
    if (field === 1) seconds = toSafeInt(value);
    else if (field === 2) {
      const parsed = toSafeInt(value);
      if (parsed !== undefined && parsed >= 0 && parsed < 1_000_000_000) {
        nanos = parsed;
      }
    }
  });
  if (
    seconds === undefined ||
    seconds < MIN_TIMESTAMP_SECONDS ||
    seconds > MAX_TIMESTAMP_SECONDS
  ) {
    return undefined;
  }
  const ms = seconds * 1000 + Math.floor(nanos / 1_000_000);
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function decodeMetadataTimestamp(bytes) {
  let timestamp;
  walkProtobufFields(bytes, 0, bytes.byteLength, (field, wireType, value) => {
    if (field === 1 && wireType === 2 && value instanceof Uint8Array) {
      timestamp ??= decodeProtobufTimestamp(value);
    }
  });
  return timestamp;
}

function readValidHttpStatus(value) {
  if (typeof value === "bigint") {
    const num = toSafeInt(value);
    return num !== undefined && num >= 100 && num <= 599 ? num : undefined;
  }
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  ) {
    return value;
  }
  return undefined;
}

function readCleanString(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractRpcDetailFields(detail, out) {
  if (!detail || typeof detail !== "object") return;
  out.rpcReason ??= readCleanString(detail.reason);
  const metadata = detail.metadata;
  if (metadata && typeof metadata === "object") {
    const resetTs = readCleanString(metadata.quotaResetTimeStamp);
    if (resetTs && !Number.isNaN(Date.parse(resetTs))) {
      out.quotaResetAt ??= resetTs;
    }
    out.quotaResetDelay ??= readCleanString(metadata.quotaResetDelay);
  }
}

function decodeErrorDetails(bytes) {
  let shortMsg;
  let fullMsg;
  let altMsg;
  let rawJsonBody;
  let httpStatus;
  let rpcStatus;
  const rpcMeta = {};

  walkProtobufFields(bytes, 0, bytes.byteLength, (field, wireType, value) => {
    if (field === 7 && wireType === 0) {
      httpStatus ??= readValidHttpStatus(value);
      return;
    }
    if (wireType !== 2 || !(value instanceof Uint8Array)) return;
    if (field === 1) shortMsg ??= decodeUtf8Bounded(value);
    else if (field === 2) fullMsg ??= decodeUtf8Bounded(value);
    else if (field === 5) rawJsonBody ??= decodeUtf8Bounded(value);
    else if (field === 9) altMsg ??= decodeUtf8Bounded(value);
    else if (field === 10) {
      const detailJson = decodeUtf8Bounded(value);
      if (detailJson) {
        try {
          extractRpcDetailFields(JSON.parse(detailJson), rpcMeta);
        } catch {
          // Ignore malformed detail entries.
        }
      }
    }
  });

  if (rawJsonBody) {
    try {
      const parsed = JSON.parse(rawJsonBody);
      const errObj = parsed?.error;
      if (errObj && typeof errObj === "object") {
        httpStatus ??= readValidHttpStatus(errObj.code);
        rpcStatus ??= readCleanString(errObj.status);
        if (Array.isArray(errObj.details)) {
          for (const detail of errObj.details) {
            extractRpcDetailFields(detail, rpcMeta);
          }
        }
      }
    } catch {
      // Ignore non-JSON response bodies.
    }
  }

  const error = fullMsg ?? shortMsg ?? altMsg;
  if (!error) return undefined;
  return {
    error,
    ...(shortMsg ? { shortMessage: shortMsg } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(rpcStatus ? { rpcStatus } : {}),
    ...(rpcMeta.rpcReason ? { rpcReason: rpcMeta.rpcReason } : {}),
    ...(rpcMeta.quotaResetAt ? { quotaResetAt: rpcMeta.quotaResetAt } : {}),
    ...(rpcMeta.quotaResetDelay
      ? { quotaResetDelay: rpcMeta.quotaResetDelay }
      : {}),
  };
}

function decodeErrorMessageContainer(bytes) {
  let details;
  walkProtobufFields(bytes, 0, bytes.byteLength, (field, wireType, value) => {
    if (field === 3 && wireType === 2 && value instanceof Uint8Array) {
      details ??= decodeErrorDetails(value);
    }
  });
  return details;
}

/**
 * Decode a `step_type = 17` (`ERROR_MESSAGE`) `step_payload` protobuf blob
 * (with optional `metadata` column fallback for the timestamp). Never throws.
 */
function decodeAntigravityErrorStepPayload(stepPayload, metadata) {
  if (
    !(stepPayload instanceof Uint8Array) ||
    stepPayload.byteLength === 0 ||
    stepPayload.byteLength > MAX_STEP_PAYLOAD_BYTES
  ) {
    return undefined;
  }
  let mismatchedType = false;
  let timestamp;
  let details;
  walkProtobufFields(
    stepPayload,
    0,
    stepPayload.byteLength,
    (field, wireType, value) => {
      if (field === 1 && wireType === 0 && typeof value === "bigint") {
        if (value !== BigInt(STEP_TYPE_ERROR_MESSAGE)) mismatchedType = true;
      } else if (field === 5 && wireType === 2 && value instanceof Uint8Array) {
        timestamp ??= decodeMetadataTimestamp(value);
      } else if (
        field === 24 &&
        wireType === 2 &&
        value instanceof Uint8Array
      ) {
        details ??= decodeErrorMessageContainer(value);
      }
    },
  );
  if (mismatchedType || !details) return undefined;
  if (
    !timestamp &&
    metadata instanceof Uint8Array &&
    metadata.byteLength > 0 &&
    metadata.byteLength <= MAX_METADATA_BYTES
  ) {
    timestamp = decodeMetadataTimestamp(metadata);
  }
  return {
    ...details,
    ...(timestamp ? { timestamp } : {}),
  };
}

function decodeErrorRow(row) {
  if (!row || !Number.isSafeInteger(row.idx) || row.idx < 0) return undefined;
  const decoded = decodeAntigravityErrorStepPayload(
    row.step_payload,
    row.metadata,
  );
  return decoded ? { step: row.idx, ...decoded } : undefined;
}

// Keep raw protobuf blobs (up to 1 MiB per row) and decoding inside the worker.
function readAntigravityErrors(req) {
  const latest = req.op === "antigravity.latestError";
  const includeStamp = latest && req.includeStamp === true;
  const missing = latest
    ? includeStamp
      ? { step: undefined, stamp: undefined }
      : undefined
    : [];
  let path, immutable, stamp;
  try {
    const scope = realpathSync(req.scope);
    if (scope !== req.scope) return missing;
    path = join(scope, `${req.conversationId}.db`);
    const info = assertInStoreSync(scope, path, false);
    if (!info) return missing;
    const wal = assertInStoreSync(scope, `${path}-wal`, false);
    const shm = assertInStoreSync(scope, `${path}-shm`, false);
    // A normal read-only open can still create missing sidecars. Immutable
    // ignores WAL frames, so use it only when the live pair is absent.
    immutable = !(wal && shm);
    if (includeStamp) {
      stamp = `${statStamp(info)}|${wal ? statStamp(wal) : "none"}|${shm ? "shm" : "none"}`;
    }
  } catch {
    return missing;
  }
  const { entry } = openEntry(path, path, undefined, false, immutable);
  try {
    if (latest) {
      const row = getStatement(
        entry,
        `SELECT idx, step_type,
           CASE WHEN step_type = ? AND length(step_payload) <= ? THEN step_payload END AS step_payload,
           CASE WHEN step_type = ? AND length(metadata) <= ? THEN metadata END AS metadata
         FROM steps ORDER BY idx DESC LIMIT 1`,
      ).get(
        STEP_TYPE_ERROR_MESSAGE,
        MAX_STEP_PAYLOAD_BYTES,
        STEP_TYPE_ERROR_MESSAGE,
        MAX_METADATA_BYTES,
      );
      const step =
        row?.step_type === STEP_TYPE_ERROR_MESSAGE
          ? decodeErrorRow(row)
          : undefined;
      return includeStamp ? { step, stamp } : step;
    }

    const stmt = getStatement(
      entry,
      `SELECT idx, step_payload,
         CASE WHEN length(metadata) <= ? THEN metadata END AS metadata
       FROM steps
       WHERE step_type = ? AND idx > ? AND idx < ?
         AND step_payload IS NOT NULL AND length(step_payload) <= ?
       ORDER BY idx ASC LIMIT ?`,
    );
    const errors = new Map();
    entry.db.exec("BEGIN");
    for (const [start, end] of req.ranges) {
      if (errors.size >= 256) break;
      const rows = stmt.all(
        MAX_METADATA_BYTES,
        STEP_TYPE_ERROR_MESSAGE,
        start,
        end,
        MAX_STEP_PAYLOAD_BYTES,
        Math.min(req.limit, 256 - errors.size),
      );
      for (const row of rows) {
        if (errors.has(row.idx)) continue;
        const decoded = decodeErrorRow(row);
        if (decoded) errors.set(row.idx, decoded);
      }
    }
    entry.db.exec("COMMIT");
    return [...errors.values()];
  } finally {
    // Ephemeral even on failure. Closing also rolls back a failed read.
    closeEntry(entry);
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
    case "codex.seedThreadIndex":
      return handleCodexSeedThreadIndex(req);
    case "antigravity.errorRanges":
    case "antigravity.latestError":
      return readAntigravityErrors(req);
    case "antigravity.supportsRootSettlement":
    case "antigravity.readChildStatuses":
    case "antigravity.readActiveDirectChildren":
      return handleTrackerRead(req);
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
