#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const ledgerRelativePath = "scripts/provider-sqlite-boundary.json";
const ledgerPath = path.join(repoRoot, ledgerRelativePath);

const SOURCE_PATHSPEC = ":(glob)packages/server/src/**";
const SOURCE_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EXCLUDED_SOURCE =
  /(?:\/__tests__\/|\/test\/|\/tests\/|\/generated\/|\.test\.|\.spec\.|\.test-support\.|\.d\.ts$)/;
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

function unwrapExpression(node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function propertyNameText(node) {
  if (!node) return undefined;
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

function isInTypePosition(node) {
  for (let current = node; current; current = current.parent) {
    if (
      ts.isTypeNode(current) ||
      ts.isTypeQueryNode(current) ||
      ts.isInterfaceDeclaration(current) ||
      ts.isTypeAliasDeclaration(current)
    ) {
      return true;
    }
  }
  return false;
}

function isDeclarationName(node) {
  const parent = node.parent;
  if (!parent) return false;
  if (
    ts.isImportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isVariableDeclaration(parent) ||
    ts.isParameter(parent) ||
    ts.isFunctionDeclaration(parent) ||
    ts.isClassDeclaration(parent) ||
    ts.isBindingElement(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isPropertySignature(parent)
  ) {
    return parent.name === node;
  }
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return true;
  }
  return false;
}

/**
 * Find every builtin SQLite import/require (`node:sqlite`, `bun:sqlite`,
 * `better-sqlite3`) and `loadSqliteDriver` / `openSqliteOrThrow` usage in
 * `source` (resolving import aliases, namespaces, bracket accesses, and
 * escaped bindings).
 */
export function findProviderSqliteSites(file, source) {
  if (
    !/(?:node:sqlite|bun:sqlite|better-sqlite3|loadSqliteDriver|openSqliteOrThrow|storage\/sqlite|@yep-anywhere\/shared)/.test(
      source,
    )
  ) {
    return [];
  }

  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  const sites = [];
  const createRequireNames = new Set();
  const requireAliases = new Set(["require"]);
  const driverBindings = new Map(); // local identifier -> canonical API name
  const sqliteNamespaces = new Set(); // namespace/default import of sqlite helper module
  const aliasDefinitionNodes = new WeakSet();
  const handledNodes = new WeakSet();

  const record = (node, kind, detail) => {
    sites.push({
      file,
      line:
        sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          .line + 1,
      kind,
      detail,
      providerOwned: isProviderOwnedPath(file),
    });
  };

  // Pass 1: inspect top-level imports & re-exports.
  for (const statement of sourceFile.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const mod = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly) continue;

      if (mod === "node:module" || mod === "module") {
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            if ((el.propertyName ?? el.name).text === "createRequire") {
              createRequireNames.add(el.name.text);
            }
          }
        }
        continue;
      }

      if (BUILTIN_SQLITE_MODULES.has(mod)) {
        record(statement, "builtin-import", mod);
        continue;
      }

      if (clause.namedBindings) {
        if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const imported = (el.propertyName ?? el.name).text;
            if (DRIVER_APIS.has(imported)) {
              driverBindings.set(el.name.text, imported);
            }
          }
        } else if (
          ts.isNamespaceImport(clause.namedBindings) &&
          /(?:sqlite|@yep-anywhere\/shared)/.test(mod)
        ) {
          sqliteNamespaces.add(clause.namedBindings.name.text);
        }
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      !statement.isTypeOnly
    ) {
      const mod = statement.moduleSpecifier.text;
      if (BUILTIN_SQLITE_MODULES.has(mod)) {
        record(statement, "builtin-export", mod);
      } else if (
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause)
      ) {
        for (const el of statement.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const exported = (el.propertyName ?? el.name).text;
          if (DRIVER_APIS.has(exported)) {
            record(el, "driver-reexport", exported);
          }
        }
      }
    }
  }

  const resolveMemberDriver = (expr) => {
    const unwrapped = unwrapExpression(expr);
    if (!unwrapped) return undefined;
    if (ts.isPropertyAccessExpression(unwrapped)) {
      const base = unwrapExpression(unwrapped.expression);
      const prop = unwrapped.name.text;
      if (
        base &&
        ts.isIdentifier(base) &&
        sqliteNamespaces.has(base.text) &&
        DRIVER_APIS.has(prop)
      ) {
        return prop;
      }
    } else if (ts.isElementAccessExpression(unwrapped)) {
      const base = unwrapExpression(unwrapped.expression);
      const key = propertyNameText(
        unwrapExpression(unwrapped.argumentExpression),
      );
      if (
        base &&
        ts.isIdentifier(base) &&
        sqliteNamespaces.has(base.text) &&
        key &&
        DRIVER_APIS.has(key)
      ) {
        return key;
      }
    }
    return undefined;
  };

  // Pass 2: collect createRequire/require aliases and local driver aliases.
  const collectAliases = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpression(node.initializer);
      if (init) {
        if (
          ts.isCallExpression(init) &&
          ts.isIdentifier(init.expression) &&
          createRequireNames.has(init.expression.text) &&
          ts.isIdentifier(node.name)
        ) {
          requireAliases.add(node.name.text);
        } else if (ts.isIdentifier(init) && driverBindings.has(init.text)) {
          if (ts.isIdentifier(node.name)) {
            driverBindings.set(node.name.text, driverBindings.get(init.text));
            aliasDefinitionNodes.add(init);
          }
        } else {
          const member = resolveMemberDriver(init);
          if (member && ts.isIdentifier(node.name)) {
            driverBindings.set(node.name.text, member);
            aliasDefinitionNodes.add(init);
          }
        }
      }
    }
    ts.forEachChild(node, collectAliases);
  };
  collectAliases(sourceFile);

  const isCalleeOfCall = (node) => {
    let current = node;
    while (
      current.parent &&
      (ts.isParenthesizedExpression(current.parent) ||
        ts.isAsExpression(current.parent) ||
        ts.isNonNullExpression(current.parent) ||
        ts.isSatisfiesExpression(current.parent))
    ) {
      current = current.parent;
    }
    return (
      ts.isCallExpression(current.parent) &&
      current.parent.expression === current
    );
  };

  // Pass 3: detect builtin require()/import() and driver calls/escapes.
  const visit = (node) => {
    if (isInTypePosition(node)) return;

    if (ts.isCallExpression(node)) {
      // Dynamic import("node:sqlite")
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        BUILTIN_SQLITE_MODULES.has(node.arguments[0].text)
      ) {
        record(node, "builtin-dynamic-import", node.arguments[0].text);
      } else if (
        ts.isIdentifier(node.expression) &&
        requireAliases.has(node.expression.text) &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        BUILTIN_SQLITE_MODULES.has(node.arguments[0].text)
      ) {
        record(node, "builtin-require", node.arguments[0].text);
      } else {
        const callee = unwrapExpression(node.expression);
        let api;
        if (callee && ts.isIdentifier(callee)) {
          api = driverBindings.get(callee.text);
        } else if (callee) {
          api = resolveMemberDriver(callee);
        }
        if (api) {
          handledNodes.add(callee);
          record(node, "driver-call", api);
        }
      }
    } else if (
      (ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node)) &&
      !handledNodes.has(node) &&
      !aliasDefinitionNodes.has(node) &&
      !isCalleeOfCall(node)
    ) {
      const api = resolveMemberDriver(node);
      if (api) {
        handledNodes.add(node);
        record(node, "driver-escape", api);
      }
    } else if (
      ts.isIdentifier(node) &&
      !handledNodes.has(node) &&
      !aliasDefinitionNodes.has(node) &&
      !isDeclarationName(node) &&
      !isCalleeOfCall(node)
    ) {
      const api = driverBindings.get(node.text);
      if (api) {
        handledNodes.add(node);
        record(node, "driver-escape", api);
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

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

function listServerSources() {
  const output = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      SOURCE_PATHSPEC,
    ],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return [...new Set(output.split("\0"))]
    .filter((file) => SOURCE_EXTENSION.test(file))
    .filter((file) => !EXCLUDED_SOURCE.test(`/${file}`))
    .sort();
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const config = JSON.parse(await readFile(ledgerPath, "utf8"));
  const sites = [];
  for (const file of listServerSources()) {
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
