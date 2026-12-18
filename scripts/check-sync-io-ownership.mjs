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
const ledgerRelativePath = "scripts/sync-io-ownership.json";
const ledgerPath = path.join(repoRoot, ledgerRelativePath);

const SOURCE_PATHSPEC = ":(glob)packages/server/src/**";
const SOURCE_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EXCLUDED_SOURCE =
  /(?:\/__tests__\/|\/test\/|\/tests\/|\/generated\/|\.test\.|\.spec\.|\.test-support\.|\.d\.ts$)/;
const MIN_NOTE_LENGTH = 20;

const SYNC_SUBPROCESS_APIS = new Set(["execSync", "execFileSync", "spawnSync"]);

/**
 * Isolated worker threads and CLI-only entrypoints that do not execute on the
 * main HTTP/WebSocket server event loop.
 */
export const EXCLUDED_FILES = new Map([
  [
    "packages/server/src/cli.ts",
    "cli-init: standalone CLI bootstrap, not part of the running server event loop",
  ],
  [
    "packages/server/src/storage/provider-sqlite-worker.mjs",
    "isolated-worker: dedicated worker thread for off-loop provider SQLite I/O",
  ],
  [
    "packages/server/src/session-sandbox-port-broker.mjs",
    "isolated-worker: dedicated sandbox port-broker helper process",
  ],
  [
    "packages/server/src/watcher/focused-directory-worker.mjs",
    "isolated-worker: dedicated worker thread for focused directory watching",
  ],
  [
    "packages/server/src/projects/project-service-worker.ts",
    "isolated-worker: dedicated worker process for project service runtime",
  ],
  [
    "packages/server/src/sessions/summary-parser-worker-entry.ts",
    "isolated-worker: dedicated child process for summary parsing",
  ],
  [
    "packages/server/src/sdk/providers/provider-runtime-worker.ts",
    "isolated-worker: dedicated worker process for provider runtimes",
  ],
  [
    "packages/server/src/highlighting/highlight-worker.mjs",
    "isolated-worker: dedicated worker thread for syntax highlighting",
  ],
]);

/**
 * Hot-path server domains where synchronous `node:fs` (`*Sync`) calls block the
 * event loop during ordinary list/detail/watch/render/log operations.
 * Startup/CLI init modules outside these domains remain unencumbered for fs,
 * while synchronous subprocess calls are enforced across all non-excluded files.
 */
const HOT_PATH_FS_PATTERNS = [
  /^packages\/server\/src\/sessions\//,
  /^packages\/server\/src\/projects\//,
  /^packages\/server\/src\/routes\//,
  /^packages\/server\/src\/watcher\//,
  /^packages\/server\/src\/indexes\//,
  /^packages\/server\/src\/augments\//,
  /^packages\/server\/src\/logging\//,
  /^packages\/server\/src\/core-api\//,
  /^packages\/server\/src\/services\/retained-session-query\.ts$/,
  /^packages\/server\/src\/services\/RetainedSessionCollections\.ts$/,
  /^packages\/server\/src\/services\/SessionCatalogService\.ts$/,
  /^packages\/server\/src\/services\/session-collection-sql\.ts$/,
  /^packages\/server\/src\/services\/session-query-checkpoint\.ts$/,
];

export const ENFORCED_SECTIONS = {
  hotPathFs: {
    section: "hotPathFs",
    advice:
      "Use async node:fs/promises APIs on server hot paths instead of synchronous *Sync filesystem calls (topics/performance-contract.md).",
  },
  subprocess: {
    section: "subprocess",
    advice:
      "Use async execFile/spawn instead of synchronous execSync/execFileSync/spawnSync in server-reachable modules (topics/performance-contract.md).",
  },
};

export function classifyFileDomain(file) {
  const exclusion = EXCLUDED_FILES.get(file);
  if (exclusion) return { category: "excluded", detail: exclusion };
  const isHotPathFs = HOT_PATH_FS_PATTERNS.some((pattern) =>
    pattern.test(file),
  );
  return {
    category: isHotPathFs ? "hot-path" : "startup-or-auxiliary",
    enforceFs: isHotPathFs,
    enforceSubprocess: true,
  };
}

export function entryKey(site) {
  return `${site.file}::${site.owner}::${site.api}`;
}

function isFsModule(specifier) {
  return specifier === "node:fs" || specifier === "fs";
}

function isChildProcessModule(specifier) {
  return specifier === "node:child_process" || specifier === "child_process";
}

function isSyncFsApi(name) {
  return typeof name === "string" && name.endsWith("Sync");
}

function isSyncSubprocessApi(name) {
  return typeof name === "string" && SYNC_SUBPROCESS_APIS.has(name);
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

function enclosingClassName(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (
      (ts.isClassDeclaration(current) || ts.isClassExpression(current)) &&
      current.name
    ) {
      return current.name.text;
    }
  }
  return undefined;
}

function resolveOwnerName(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isConstructorDeclaration(current)) {
      const cls = enclosingClassName(current);
      return cls ? `${cls}.constructor` : "constructor";
    }
    if (
      ts.isMethodDeclaration(current) ||
      ts.isGetAccessorDeclaration(current) ||
      ts.isSetAccessorDeclaration(current)
    ) {
      const method = propertyNameText(current.name);
      if (method) {
        const cls = enclosingClassName(current);
        return cls ? `${cls}.${method}` : method;
      }
    }
    if (ts.isFunctionDeclaration(current) && current.name) {
      return current.name.text;
    }
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) {
      if (ts.isFunctionExpression(current) && current.name) {
        return current.name.text;
      }
      const parent = current.parent;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
        return parent.name.text;
      }
      if (ts.isPropertyDeclaration(parent)) {
        const prop = propertyNameText(parent.name);
        if (prop) {
          const cls = enclosingClassName(parent);
          return cls ? `${cls}.${prop}` : prop;
        }
      }
      if (ts.isPropertyAssignment(parent)) {
        const prop = propertyNameText(parent.name);
        if (prop) return prop;
      }
    }
  }
  return "<module>";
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

function moduleFromRequireCall(expr, requireAliases) {
  const unwrapped = unwrapExpression(expr);
  if (!unwrapped) return undefined;
  if (ts.isAwaitExpression(unwrapped)) {
    const inner = unwrapExpression(unwrapped.expression);
    if (
      inner &&
      ts.isCallExpression(inner) &&
      inner.expression.kind === ts.SyntaxKind.ImportKeyword &&
      inner.arguments.length >= 1 &&
      ts.isStringLiteral(inner.arguments[0])
    ) {
      return inner.arguments[0].text;
    }
    return undefined;
  }
  if (
    ts.isCallExpression(unwrapped) &&
    ts.isIdentifier(unwrapped.expression) &&
    requireAliases.has(unwrapped.expression.text) &&
    unwrapped.arguments.length >= 1 &&
    ts.isStringLiteral(unwrapped.arguments[0])
  ) {
    return unwrapped.arguments[0].text;
  }
  return undefined;
}

/**
 * Find every synchronous `node:fs` (`*Sync`) and `node:child_process`
 * (`execSync`, `execFileSync`, `spawnSync`) call or escaped binding in `source`.
 * Resolves import aliases, namespace/default imports, `require`/`createRequire`,
 * destructuring aliases, bracket property accesses, and escaped function refs.
 */
export function findSyncIoSites(file, source) {
  if (
    !/(?:Sync|node:fs|["']fs["']|child_process|createRequire|require\s*\()/.test(
      source,
    )
  ) {
    return [];
  }

  const domain = classifyFileDomain(file);
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  // Module namespace bindings: local identifier -> "fs" | "subprocess"
  const namespaceBindings = new Map();
  // Direct API bindings: local identifier -> { kind: "fs" | "subprocess", api: string }
  const apiBindings = new Map();
  // `createRequire` / `require` helpers for CJS-style builtin loads.
  const createRequireNames = new Set();
  const requireAliases = new Set(["require"]);
  // Identifier / expression nodes that are consumed solely as alias definitions
  // so they are not also flagged as escaped bindings.
  const aliasDefinitionNodes = new WeakSet();

  const registerModuleBinding = (mod, nameNode, kindOverride) => {
    const modKind =
      kindOverride ??
      (isFsModule(mod)
        ? "fs"
        : isChildProcessModule(mod)
          ? "subprocess"
          : undefined);
    if (!modKind) return;

    if (ts.isIdentifier(nameNode)) {
      namespaceBindings.set(nameNode.text, modKind);
    } else if (ts.isObjectBindingPattern(nameNode)) {
      for (const element of nameNode.elements) {
        if (!ts.isIdentifier(element.name)) continue;
        const imported =
          propertyNameText(element.propertyName) ?? element.name.text;
        if (modKind === "fs" && isSyncFsApi(imported)) {
          apiBindings.set(element.name.text, { kind: "fs", api: imported });
        } else if (modKind === "subprocess" && isSyncSubprocessApi(imported)) {
          apiBindings.set(element.name.text, {
            kind: "subprocess",
            api: imported,
          });
        }
      }
    }
  };

  // Pass 1: collect imports.
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      continue;
    }
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const mod = statement.moduleSpecifier.text;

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

    const modKind = isFsModule(mod)
      ? "fs"
      : isChildProcessModule(mod)
        ? "subprocess"
        : undefined;
    if (!modKind) continue;

    if (clause.name) {
      namespaceBindings.set(clause.name.text, modKind);
    }
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        namespaceBindings.set(clause.namedBindings.name.text, modKind);
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const imported = (el.propertyName ?? el.name).text;
          const local = el.name.text;
          if (modKind === "fs" && isSyncFsApi(imported)) {
            apiBindings.set(local, { kind: "fs", api: imported });
          } else if (
            modKind === "subprocess" &&
            isSyncSubprocessApi(imported)
          ) {
            apiBindings.set(local, { kind: "subprocess", api: imported });
          }
        }
      }
    }
  }

  const resolveMemberApi = (expr) => {
    const unwrapped = unwrapExpression(expr);
    if (!unwrapped) return undefined;
    if (ts.isPropertyAccessExpression(unwrapped)) {
      const base = unwrapExpression(unwrapped.expression);
      if (base && ts.isIdentifier(base)) {
        const nsKind = namespaceBindings.get(base.text);
        const prop = unwrapped.name.text;
        if (nsKind === "fs" && isSyncFsApi(prop)) {
          return { kind: "fs", api: prop };
        }
        if (nsKind === "subprocess" && isSyncSubprocessApi(prop)) {
          return { kind: "subprocess", api: prop };
        }
      }
      return undefined;
    }
    if (ts.isElementAccessExpression(unwrapped)) {
      const base = unwrapExpression(unwrapped.expression);
      const key = propertyNameText(
        unwrapExpression(unwrapped.argumentExpression),
      );
      if (base && ts.isIdentifier(base) && key) {
        const nsKind = namespaceBindings.get(base.text);
        if (nsKind === "fs" && isSyncFsApi(key)) {
          return { kind: "fs", api: key };
        }
        if (nsKind === "subprocess" && isSyncSubprocessApi(key)) {
          return { kind: "subprocess", api: key };
        }
      }
    }
    return undefined;
  };

  // Pass 2: collect local alias/destructuring/require bindings so subsequent
  // calls and escapes resolve back to the canonical imported API name.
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
        } else {
          const reqMod = moduleFromRequireCall(init, requireAliases);
          if (reqMod) {
            registerModuleBinding(reqMod, node.name);
            aliasDefinitionNodes.add(init);
          } else if (ts.isIdentifier(init)) {
            if (namespaceBindings.has(init.text)) {
              registerModuleBinding(
                "",
                node.name,
                namespaceBindings.get(init.text),
              );
              aliasDefinitionNodes.add(init);
            } else if (
              apiBindings.has(init.text) &&
              ts.isIdentifier(node.name)
            ) {
              apiBindings.set(node.name.text, apiBindings.get(init.text));
              aliasDefinitionNodes.add(init);
            }
          } else {
            const memberApi = resolveMemberApi(init);
            if (memberApi && ts.isIdentifier(node.name)) {
              apiBindings.set(node.name.text, memberApi);
              aliasDefinitionNodes.add(init);
            }
          }
        }
      }
    }
    ts.forEachChild(node, collectAliases);
  };
  collectAliases(sourceFile);

  if (namespaceBindings.size === 0 && apiBindings.size === 0) return [];

  const sites = [];
  const handledNodes = new WeakSet();

  const recordSite = (node, resolved, mode) => {
    const section =
      resolved.kind === "subprocess"
        ? "subprocess"
        : domain.enforceFs
          ? "hotPathFs"
          : "untrackedFs";
    sites.push({
      file,
      line:
        sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          .line + 1,
      owner: resolveOwnerName(node),
      kind: resolved.kind,
      api: resolved.api,
      mode,
      section,
      domain: domain.category,
    });
  };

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

  const isDeclarationName = (node) => {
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
  };

  const isSafeInspection = (node) => {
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
    return ts.isTypeOfExpression(current.parent);
  };

  const visit = (node) => {
    if (isInTypePosition(node)) return;

    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression);
      let resolved;
      if (callee && ts.isIdentifier(callee)) {
        resolved = apiBindings.get(callee.text);
      } else if (callee) {
        resolved = resolveMemberApi(callee);
      }
      if (resolved) {
        handledNodes.add(callee);
        recordSite(node, resolved, "call");
      }
    } else if (
      (ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node)) &&
      !handledNodes.has(node) &&
      !aliasDefinitionNodes.has(node) &&
      !isCalleeOfCall(node) &&
      !isSafeInspection(node)
    ) {
      const resolved = resolveMemberApi(node);
      if (resolved) {
        handledNodes.add(node);
        recordSite(node, resolved, "escape");
      }
    } else if (
      ts.isIdentifier(node) &&
      !handledNodes.has(node) &&
      !aliasDefinitionNodes.has(node) &&
      !isDeclarationName(node) &&
      !isCalleeOfCall(node) &&
      !isSafeInspection(node)
    ) {
      const resolved = apiBindings.get(node.text);
      if (resolved) {
        handledNodes.add(node);
        recordSite(node, resolved, "escape");
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return sites;
}

/**
 * Compare enforced hot-path fs and subprocess sites against the ledger.
 * Entries are keyed by `file::owner::api` and only shrink.
 */
export function checkLedger(ledger, sites) {
  const errors = [];
  const lowerable = [];

  for (const [sectionName, rule] of Object.entries(ENFORCED_SECTIONS)) {
    const counts = new Map();
    for (const site of sites) {
      if (site.section !== sectionName) continue;
      if (site.domain === "excluded") continue;
      const key = entryKey(site);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    const entries = ledger[rule.section] ?? {};
    for (const [key, count] of counts) {
      const entry = entries[key];
      if (!entry) {
        errors.push(
          `${key}: ${count} unrecorded ${sectionName} call${count === 1 ? "" : "s"}. ${rule.advice}`,
        );
      } else if (count > entry.count) {
        errors.push(
          `${key}: ${count} ${sectionName} calls exceeds recorded ${entry.count}. ${rule.advice}`,
        );
      }
    }

    for (const [key, entry] of Object.entries(entries)) {
      const count = counts.get(key) ?? 0;
      if (!Number.isInteger(entry?.count) || entry.count < 1) {
        errors.push(`${key}: ${sectionName} count must be a positive integer`);
        continue;
      }
      if (
        typeof entry.reason !== "string" ||
        entry.reason.trim().length < MIN_NOTE_LENGTH
      ) {
        errors.push(
          `${key}: ${sectionName} entry needs "reason" (>= ${MIN_NOTE_LENGTH} chars) explaining why synchronous I/O remains`,
        );
      }
      if (count < entry.count) {
        lowerable.push({
          section: rule.section,
          key,
          count,
          recorded: entry.count,
        });
      }
    }
  }

  return { errors, lowerable };
}

function usage() {
  console.log(`Usage: node scripts/check-sync-io-ownership.mjs [options]

Options:
  --record          Lower recorded counts to the current counts and retire
                    entries with 0 remaining calls. Never adds or raises.
  --list [section]  Print every detected site, or only one section:
                    hotPathFs, subprocess, untrackedFs, or excluded.
  -h, --help        Show help.

The check enforces a shrink-only ledger (${ledgerRelativePath}) over hot-path
server synchronous fs (*Sync) calls and all server-reachable synchronous
subprocess calls (execSync, execFileSync, spawnSync), keyed by
file::owner::api.
`);
}

function parseArgs(argv) {
  const options = { record: false, list: false, listSection: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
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
      const next = argv[index + 1];
      if (next && !next.startsWith("-")) {
        options.listSection = next;
        index += 1;
      }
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
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  const sites = [];
  for (const file of listServerSources()) {
    let source;
    try {
      source = await readFile(path.join(repoRoot, file), "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    sites.push(...findSyncIoSites(file, source));
  }

  const totals = { hotPathFs: 0, subprocess: 0, untrackedFs: 0, excluded: 0 };
  for (const site of sites) {
    if (site.domain === "excluded") totals.excluded += 1;
    else totals[site.section] = (totals[site.section] ?? 0) + 1;
  }
  console.log(
    `Sync I/O ownership: ${sites.length} server sites (${totals.hotPathFs} hotPathFs, ${totals.subprocess} subprocess, ${totals.untrackedFs} startup/auxiliary fs, ${totals.excluded} excluded worker/CLI).`,
  );

  if (options.list) {
    for (const site of sites) {
      const bucket = site.domain === "excluded" ? "excluded" : site.section;
      if (options.listSection && bucket !== options.listSection) continue;
      console.log(
        `  ${bucket.padEnd(12)} ${entryKey(site)}  :${site.line} (${site.mode})`,
      );
    }
  }

  const { errors, lowerable } = checkLedger(ledger, sites);
  if (errors.length > 0) {
    for (const error of errors) {
      console.error(`sync-io-ownership: ${error}`);
    }
    console.error(
      `Recorded hot-path sync I/O counts only shrink. New hot-path entries are banned; migrate callers to async I/O or obtain maintainer approval for ${ledgerRelativePath}.`,
    );
    process.exit(1);
  }

  if (options.record) {
    for (const { section, key, count } of lowerable) {
      if (count === 0) delete ledger[section][key];
      else ledger[section][key].count = count;
    }
    if (lowerable.length > 0) {
      ledger.updated = new Date().toISOString().slice(0, 10);
      await writeFile(
        ledgerPath,
        `${JSON.stringify(ledger, null, 2)}\n`,
        "utf8",
      );
    }
    console.log(
      lowerable.length > 0
        ? `sync-io-ownership: lowered or retired ${lowerable.length} entries.`
        : "sync-io-ownership: all recorded counts already match.",
    );
  } else if (lowerable.length > 0) {
    console.log(
      `sync-io-ownership: below the recorded count; run pnpm sync-io:check --record to ratchet ${lowerable
        .map(({ key, count, recorded }) => `${key} ${recorded}->${count}`)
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
