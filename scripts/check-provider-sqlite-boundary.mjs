#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  listServerProductionSources,
  scanScopedModuleUsages,
} from "./lib/server-source-ast.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const ledgerRelativePath = "scripts/provider-sqlite-boundary.json";
const ledgerPath = path.join(repoRoot, ledgerRelativePath);
const MIN_NOTE_LENGTH = 20;

const BUILTIN_SQLITE_MODULES = new Set([
  "node:sqlite",
  "bun:sqlite",
  "better-sqlite3",
]);
const DRIVER_APIS = new Set(["loadSqliteDriver", "openSqliteOrThrow"]);

/**
 * Provider-owned server domains that must never directly open SQLite on the
 * main event loop; all provider SQLite access belongs in
 * `packages/server/src/storage/provider-sqlite-worker.mjs`.
 */
const PROVIDER_OWNED_PATTERNS = [
  /^packages\/server\/src\/sessions\//,
  /^packages\/server\/src\/projects\//,
  /^packages\/server\/src\/sdk\/providers\//,
  /^packages\/server\/src\/routes\//,
];

export function isProviderOwnedPath(file) {
  return PROVIDER_OWNED_PATTERNS.some((pattern) => pattern.test(file));
}

/**
 * Find every builtin SQLite import/require (`node:sqlite`, `bun:sqlite`,
 * `better-sqlite3`) and `loadSqliteDriver` / `openSqliteOrThrow` usage in
 * `source`, resolving lexical scopes, aliases, dynamic imports, namespace
 * `createRequire`, and re-exports.
 */
export function findProviderSqliteSites(file, source) {
  if (
    !/(?:node:sqlite|bun:sqlite|better-sqlite3|loadSqliteDriver|openSqliteOrThrow|storage\/sqlite|@yep-anywhere\/shared)/.test(
      source,
    )
  ) {
    return [];
  }

  const sites = [];
  const providerOwned = isProviderOwnedPath(file);

  scanScopedModuleUsages(file, source, {
    onModuleLoad({ line, module: mod, loadKind }) {
      if (!BUILTIN_SQLITE_MODULES.has(mod)) return;
      sites.push({
        file,
        line,
        kind: `builtin-${loadKind}`,
        detail: mod,
        providerOwned,
      });
    },
    resolveApi(_mod, propName) {
      return DRIVER_APIS.has(propName) ? propName : undefined;
    },
    resolveStarReexport(mod) {
      if (
        /(?:^|\/)sqlite(?:\.(?:[cm]?[jt]s))?$/.test(mod) ||
        mod === "@yep-anywhere/shared/sqlite" ||
        mod === "@yep-anywhere/shared"
      ) {
        return mod;
      }
      return undefined;
    },
    onApiUsage({ line, api, mode }) {
      sites.push({
        file,
        line,
        kind: `driver-${mode}`,
        detail: api,
        providerOwned,
      });
    },
  });

  return sites;
}

/**
 * Validate every detected SQLite driver/builtin site against the boundary
 * configuration (`allowedProviderWorkers`, `allowedYaDatabases`, and
 * shrink-only `pendingMigration`).
 */
export function checkBoundary(config, sites) {
  const errors = [];
  const lowerable = [];

  const allowedWorkers = new Set(
    Object.keys(config.allowedProviderWorkers ?? {}),
  );
  const allowedYaDbs = new Set(Object.keys(config.allowedYaDatabases ?? {}));
  const pending = config.pendingMigration ?? {};

  // Provider-owned modules must never be placed in allowedYaDatabases.
  for (const file of allowedYaDbs) {
    if (isProviderOwnedPath(file)) {
      errors.push(
        `${file}: provider-owned module cannot be listed in allowedYaDatabases; route provider SQLite reads through ProviderSqliteWorkerHost`,
      );
    }
  }

  const countsByFile = new Map();
  for (const site of sites) {
    countsByFile.set(site.file, (countsByFile.get(site.file) ?? 0) + 1);
  }

  for (const [file, count] of countsByFile) {
    if (allowedWorkers.has(file) || allowedYaDbs.has(file)) continue;
    const entry = pending[file];
    if (!entry) {
      errors.push(
        `${file}: ${count} direct SQLite import/driver site${count === 1 ? "" : "s"} outside ProviderSqliteWorkerHost and allowed YA-owned database modules. Route provider SQLite reads through packages/server/src/storage/provider-sqlite-worker.mjs (topics/performance-contract.md).`,
      );
    } else if (count > entry.count) {
      errors.push(
        `${file}: ${count} direct SQLite sites exceeds pendingMigration count ${entry.count}.`,
      );
    }
  }

  for (const [file, entry] of Object.entries(pending)) {
    const count = countsByFile.get(file) ?? 0;
    if (!Number.isInteger(entry?.count) || entry.count < 1) {
      errors.push(`${file}: pendingMigration count must be a positive integer`);
      continue;
    }
    if (
      typeof entry.reason !== "string" ||
      entry.reason.trim().length < MIN_NOTE_LENGTH
    ) {
      errors.push(
        `${file}: pendingMigration entry needs "reason" (>= ${MIN_NOTE_LENGTH} chars)`,
      );
    }
    if (count < entry.count) {
      lowerable.push({ file, count, recorded: entry.count });
    }
  }

  return { errors, lowerable };
}

function usage() {
  console.log(`Usage: node scripts/check-provider-sqlite-boundary.mjs [options]

Options:
  --record    Lower or remove pendingMigration entries whose direct SQLite
              opens have been migrated onto ProviderSqliteWorkerHost. Never
              adds or raises.
  --list      Print every detected SQLite builtin/driver site in server src.
  -h, --help  Show help.

Enforces the provider-SQLite worker boundary (${ledgerRelativePath}): provider
modules must not import builtin SQLite or call loadSqliteDriver/openSqliteOrThrow
on the main event loop.
`);
}

function parseArgs(argv) {
  const options = { record: false, list: false };
  for (const arg of argv) {
    if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    }
    if (arg === "--record") {
      options.record = true;
      continue;
    }
    if (arg === "--list") {
      options.list = true;
      continue;
    }
    console.error(`Unknown argument: ${arg}`);
    usage();
    process.exit(2);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const config = JSON.parse(await readFile(ledgerPath, "utf8"));
  const sites = [];
  for (const file of listServerProductionSources(repoRoot)) {
    let source;
    try {
      source = await readFile(path.join(repoRoot, file), "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    sites.push(...findProviderSqliteSites(file, source));
  }

  const pendingFiles = Object.keys(config.pendingMigration ?? {}).length;
  console.log(
    `Provider SQLite boundary: ${sites.length} SQLite driver/builtin sites across ${new Set(sites.map((s) => s.file)).size} files (${pendingFiles} pending Stage 2 migration).`,
  );

  if (options.list) {
    for (const site of sites) {
      console.log(
        `  ${site.kind.padEnd(22)} ${site.file}:${site.line}  (${site.detail})`,
      );
    }
  }

  const { errors, lowerable } = checkBoundary(config, sites);
  if (errors.length > 0) {
    for (const error of errors) {
      console.error(`provider-sqlite-boundary: ${error}`);
    }
    console.error(
      `Direct main-thread provider SQLite opens are forbidden. Use ProviderSqliteWorkerHost instead of adding entries to ${ledgerRelativePath}.`,
    );
    process.exit(1);
  }

  if (options.record) {
    for (const { file, count } of lowerable) {
      if (count === 0) delete config.pendingMigration[file];
      else config.pendingMigration[file].count = count;
    }
    if (lowerable.length > 0) {
      config.updated = new Date().toISOString().slice(0, 10);
      await writeFile(
        ledgerPath,
        `${JSON.stringify(config, null, 2)}\n`,
        "utf8",
      );
    }
    console.log(
      lowerable.length > 0
        ? `provider-sqlite-boundary: lowered or retired ${lowerable.length} pendingMigration entries.`
        : "provider-sqlite-boundary: all pendingMigration entries already match.",
    );
  } else if (lowerable.length > 0) {
    console.log(
      `provider-sqlite-boundary: below recorded pendingMigration count; run pnpm provider-sqlite:check --record to ratchet ${lowerable
        .map(({ file, count, recorded }) => `${file} ${recorded}->${count}`)
        .join(", ")}.`,
    );
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
