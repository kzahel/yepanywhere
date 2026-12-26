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
const ledgerRelativePath = "scripts/sync-io-ownership.json";
const ledgerPath = path.join(repoRoot, ledgerRelativePath);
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
    "packages/server/src/storage/provider-sqlite-barrier-worker.mjs",
    "isolated-worker: the same worker, held on purpose by a performance-suite run",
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
 * event loop during ordinary list/detail/watch/render/provider-route work.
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
  // Request- and turn-reachable provider adapters (e.g. routes/providers.ts -> getModelCatalogCacheKey).
  /^packages\/server\/src\/sdk\/providers\/antigravity\.ts$/,
  /^packages\/server\/src\/sdk\/providers\/antigravity-live-advance\.ts$/,
  /^packages\/server\/src\/sdk\/providers\/claude\.ts$/,
  /^packages\/server\/src\/sdk\/providers\/claude-gateway\.ts$/,
  /^packages\/server\/src\/sdk\/providers\/codex\.ts$/,
  /^packages\/server\/src\/sdk\/providers\/codex-oss\.ts$/,
  /^packages\/server\/src\/sdk\/providers\/grok-acp\.ts$/,
  /^packages\/server\/src\/sdk\/providers\/opencode\.ts$/,
  /^packages\/server\/src\/sdk\/providers\/pi\.ts$/,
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

/**
 * Find every synchronous `node:fs` (`*Sync`) and `node:child_process`
 * (`execSync`, `execFileSync`, `spawnSync`) call, re-export, or escaped binding
 * in `source`, with lexical scope awareness.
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
  const sites = [];

  scanScopedModuleUsages(file, source, {
    resolveApi(mod, propName) {
      if (isFsModule(mod) && propName.endsWith("Sync")) {
        return { kind: "fs", api: propName };
      }
      if (isChildProcessModule(mod) && SYNC_SUBPROCESS_APIS.has(propName)) {
        return { kind: "subprocess", api: propName };
      }
      return undefined;
    },
    resolveStarReexport(mod) {
      if (isFsModule(mod)) return { kind: "fs", api: "*" };
      if (isChildProcessModule(mod)) return { kind: "subprocess", api: "*" };
      return undefined;
    },
    onApiUsage({ line, owner, api, mode }) {
      const section =
        api.kind === "subprocess"
          ? "subprocess"
          : domain.enforceFs
            ? "hotPathFs"
            : "untrackedFs";
      sites.push({
        file,
        line,
        owner,
        kind: api.kind,
        api: api.api,
        mode,
        section,
        domain: domain.category,
      });
    },
  });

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

Enforces the shrink-only hot-path sync I/O ledger (${ledgerRelativePath}),
keyed by file::owner::api.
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

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  const sites = [];
  for (const file of listServerProductionSources(repoRoot)) {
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
