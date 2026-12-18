import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkBoundary,
  findProviderSqliteSites,
  isProviderOwnedPath,
} from "./check-provider-sqlite-boundary.mjs";

const SESSION_FILE = "packages/server/src/sessions/custom-reader.ts";
const ROUTE_FILE = "packages/server/src/routes/custom-route.ts";
const WORKER_FILE = "packages/server/src/storage/provider-sqlite-worker.mjs";
const YA_DB_FILE = "packages/server/src/storage/discovery-sqlite.ts";

test("detects builtin SQLite imports, namespace createRequire, destructured dynamic imports, and driver aliases/escapes", () => {
  const source = `
    import { DatabaseSync } from "node:sqlite";
    import * as nodeMod from "node:module";
    import {
      loadSqliteDriver as loadDb,
      openSqliteOrThrow,
    } from "../storage/sqlite.js";
    import * as sqliteMod from "../storage/sqlite.js";
    import type { SqliteDatabase } from "../storage/sqlite.js";

    export async function bad(path: string): Promise<SqliteDatabase | null> {
      const req = nodeMod.createRequire(import.meta.url);
      req("bun:sqlite");
      await import("better-sqlite3");
      const { loadSqliteDriver: dynLoad } = await import("../storage/sqlite.js");
      dynLoad();
      const alias = loadDb;
      alias();
      sqliteMod.openSqliteOrThrow(path);
      const fallback = openSqliteOrThrow;
      const list = [fallback];
      return list.length > 0 && DatabaseSync ? null : null;
    }
  `;

  const sites = findProviderSqliteSites(SESSION_FILE, source);
  assert.deepEqual(
    sites.map((s) => `${s.kind}:${s.detail}`),
    [
      "builtin-import:node:sqlite",
      "builtin-require:bun:sqlite",
      "builtin-dynamic-import:better-sqlite3",
      "driver-call:loadSqliteDriver",
      "driver-call:loadSqliteDriver",
      "driver-call:openSqliteOrThrow",
      "driver-escape:openSqliteOrThrow",
    ],
  );
});

test("detects side-effect SQLite imports, star re-exports of the driver shim, and closures over later bindings", () => {
  const source = `
    import "node:sqlite";
    import "bun:sqlite";
    export * from "../storage/sqlite.js";
    import * as sqliteMod from "../storage/sqlite.js";

    export function openViaLaterAlias() {
      return lateDriver();
    }
    const lateDriver = sqliteMod.loadSqliteDriver;
  `;

  const sites = findProviderSqliteSites(SESSION_FILE, source);
  assert.deepEqual(
    sites.map((s) => `${s.kind}:${s.detail}`),
    [
      "builtin-import:node:sqlite",
      "builtin-import:bun:sqlite",
      "driver-reexport:../storage/sqlite.js",
      "driver-call:loadSqliteDriver",
    ],
  );
});

test("ignores comments, type-only imports, and lexically shadowed driver bindings (including later locals)", () => {
  const source = `
    // Mentions node:sqlite, bun:sqlite, better-sqlite3, and loadSqliteDriver in a comment.
    import type { SqliteDatabase } from "../storage/sqlite.js";
    import { loadSqliteDriver } from "../storage/sqlite.js";

    export function shadowedParam(loadSqliteDriver: () => void, db: SqliteDatabase) {
      loadSqliteDriver();
      return db;
    }

    export function shadowedLocal() {
      const loadSqliteDriver = () => undefined;
      return loadSqliteDriver();
    }

    export function shadowedLaterLocal() {
      const invoke = () => loadSqliteDriver();
      const loadSqliteDriver = () => undefined;
      return invoke();
    }
  `;
  assert.deepEqual(findProviderSqliteSites(ROUTE_FILE, source), []);
});

test("checkBoundary allows worker and YA DBs, tracks shrink-only pendingMigration, and rejects new provider opens", () => {
  const config = {
    allowedProviderWorkers: {
      [WORKER_FILE]: "Dedicated worker",
    },
    allowedYaDatabases: {
      [YA_DB_FILE]: "YA discovery DB",
    },
    pendingMigration: {
      "packages/server/src/sessions/antigravity-summaries.ts": {
        count: 1,
        reason: "Temporary Stage 2 bypass awaiting worker migration.",
      },
    },
  };

  // Worker + YA DB pass; retired pendingMigration entry is flagged as lowerable.
  const clean = checkBoundary(config, [
    { file: WORKER_FILE, kind: "builtin-require", detail: "node:sqlite" },
    { file: YA_DB_FILE, kind: "driver-call", detail: "loadSqliteDriver" },
  ]);
  assert.deepEqual(clean, {
    errors: [],
    lowerable: [
      {
        file: "packages/server/src/sessions/antigravity-summaries.ts",
        count: 0,
        recorded: 1,
      },
    ],
  });

  // Unlisted provider file fails.
  const rejected = checkBoundary(config, [
    { file: SESSION_FILE, kind: "driver-call", detail: "loadSqliteDriver" },
  ]);
  assert.equal(rejected.errors.length, 1);
  assert.match(rejected.errors[0], /outside ProviderSqliteWorkerHost/);

  // Provider-owned module cannot be added to allowedYaDatabases.
  const sneaky = checkBoundary(
    {
      ...config,
      allowedYaDatabases: {
        ...config.allowedYaDatabases,
        [ROUTE_FILE]: "Disallowed shortcut",
      },
    },
    [],
  );
  assert.equal(sneaky.errors.length, 1);
  assert.match(sneaky.errors[0], /cannot be listed in allowedYaDatabases/);
  assert.equal(isProviderOwnedPath(ROUTE_FILE), true);
  assert.equal(isProviderOwnedPath(YA_DB_FILE), false);
});
