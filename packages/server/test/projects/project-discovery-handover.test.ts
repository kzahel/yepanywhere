import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, expect, it, type Mock, vi } from "vitest";
import { getLogger } from "../../src/logging/logger.js";
import type { CatalogProjectsView } from "../../src/projects/catalog-projects.js";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.js";
import { CodexSessionScanner } from "../../src/projects/codex-scanner.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { registerCodexRolloutTreeObserver } from "../../src/sessions/codex-rollout-tree-observation.js";
import { EventBus, type FileChangeEvent } from "../../src/watcher/EventBus.js";
import { withFsCounters } from "../perf-budgets/helpers/fs-counter.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";

/**
 * A discovery is discarded when a session file changes while it runs. These
 * drive that overlap by changing files after the Claude listing and before the
 * Codex one, inside a real scan of real files.
 */
let root: string;
let claudeRoot: string;
let codexRoot: string;
let bus: EventBus;
let epochs: Record<string, number | null>;
let scanner: ProjectScanner;
let invalidateCatalog: Mock<() => void>;
let duringScan: (() => Promise<void>) | undefined;
let codexReads: { directories: number; files: number };
let releaseObserver: () => void;

const cwd = (name: string) => join(root, "work", name);
const claudeFile = (project: string, session: string) =>
  join(claudeRoot, claudeCwdProjectDirectory(cwd(project)), `${session}.jsonl`);
const codexFile = (project: string, session: string) =>
  join(codexRoot, "2026", "12", project, `rollout-${session}.jsonl`);

async function writeClaude(project: string, session: string): Promise<string> {
  const file = claudeFile(project, session);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(
    file,
    `${JSON.stringify({ type: "user", uuid: session, cwd: cwd(project), message: { role: "user", content: "hi" } })}\n`,
  );
  return file;
}
async function writeCodex(project: string, session: string): Promise<string> {
  const file = codexFile(project, session);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(
    file,
    `${JSON.stringify({ type: "session_meta", payload: { id: session, cwd: cwd(project), timestamp: "2026-12-01T00:00:00Z" } })}\n`,
  );
  return file;
}
const report = (
  provider: "claude" | "codex",
  path: string,
  changeType: FileChangeEvent["changeType"] = "create",
) =>
  bus.emit({
    type: "file-change",
    provider,
    path,
    relativePath: relative(root, path),
    changeType,
    fileType: "session",
    timestamp: new Date().toISOString(),
  });

/** Scan once, counting how much of each native store it reads. */
async function scan() {
  codexReads = { directories: 0, files: 0 };
  const { result: projects, counts: claude } = await withFsCounters(
    { root: claudeRoot },
    () => scanner.listProjects(),
  );
  return {
    counts: Object.fromEntries(
      projects.map((project) => [
        relative(cwd(""), project.path),
        project.sessionCountsByProvider,
      ]),
    ),
    claudeDirectoriesListed: claude.readdir,
    codexDirectoriesListed: codexReads.directories,
    codexFilesRead: codexReads.files,
  };
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "project-handover-")));
  claudeRoot = join(root, "claude");
  codexRoot = join(root, "codex");
  for (const name of ["a", "b", "c"]) {
    await mkdir(cwd(name), { recursive: true });
    await writeClaude(name, `claude-${name}`);
    await writeCodex(name, `codex-${name}`);
  }
  bus = new EventBus();
  epochs = { claude: 1, codex: 1 };
  duringScan = undefined;
  releaseObserver = registerCodexRolloutTreeObserver(
    codexRoot,
    () => epochs.codex ?? null,
  );
  const codexScanner = new CodexSessionScanner({ sessionsDir: codexRoot });
  const codexInternals = codexScanner as unknown as {
    scanFiles(changed: string[] | null): Promise<unknown[]>;
  };
  const scanCodex = codexInternals.scanFiles.bind(codexScanner);
  vi.spyOn(codexInternals, "scanFiles").mockImplementation(async (changed) => {
    const rows = await scanCodex(changed);
    const metrics = codexScanner.getLastScanMetrics();
    codexReads.directories += metrics?.directoriesVisited ?? 0;
    codexReads.files += metrics?.sessionsParsed ?? 0;
    return rows;
  });
  // The scanner starts both listings together; hold Codex behind Claude.
  let claudeListing: Promise<unknown> | undefined;
  const listCodex = codexScanner.listProjects.bind(codexScanner);
  vi.spyOn(codexScanner, "listProjects").mockImplementation(async (options) => {
    await claudeListing;
    await duringScan?.();
    return listCodex(options);
  });
  const view: CatalogProjectsView = {
    projects: [],
    complete: true,
    version: "empty",
  };
  invalidateCatalog = vi.fn<() => void>();
  scanner = new ProjectScanner({
    projectsDir: claudeRoot,
    codexSessionsDir: codexRoot,
    codexScanner,
    eventBus: bus,
    projectFactsDatabase: openTestDiscoveryDatabase(join(root, "data")),
    getProviderObservationEpoch: (family) => epochs[family] ?? null,
    catalogProjects: {
      invalidate: invalidateCatalog,
      read: async () => view,
      peek: () => view,
    },
  });
  const claudeInternals = scanner as unknown as {
    readClaudeDirectories(): Promise<unknown>;
  };
  const listClaude = claudeInternals.readClaudeDirectories.bind(scanner);
  vi.spyOn(claudeInternals, "readClaudeDirectories").mockImplementation(() => {
    claudeListing = listClaude();
    return claudeListing;
  });
});
afterEach(async () => {
  await scanner.dispose();
  releaseObserver();
  vi.restoreAllMocks();
  closeTestDiscoveryDatabases();
  await rm(root, { recursive: true, force: true });
});

it("rereads only what changed when active writes keep discarding a discovery", async () => {
  const baseTime = Date.now();
  let elapsed = 0;
  vi.spyOn(Date, "now").mockImplementation(() => baseTime + elapsed);

  duringScan = async () => {
    report("claude", await writeClaude("a", "claude-a2"));
  };
  const first = await scan();
  expect(first.codexFilesRead).toBe(3);
  expect(first.claudeDirectoriesListed).toBeGreaterThan(3);
  // The write landed after this scan listed its directory.
  expect(first.counts.a).toEqual({ claude: 1, codex: 1 });

  // Past the Codex scanner's own TTL, so only its coverage can spare the walk.
  elapsed += 60_000;
  duringScan = async () => {
    report("codex", await writeCodex("b", "codex-b2"));
  };
  const second = await scan();
  expect(second.claudeDirectoriesListed).toBe(1);
  expect(second.counts.a).toEqual({ claude: 2, codex: 1 });
  // Written before the Codex read of this same scan, so already included.
  expect(second.codexDirectoriesListed).toBe(0);
  expect(second.codexFilesRead).toBe(1);
  expect(second.counts.b).toEqual({ claude: 1, codex: 2 });

  // A new project and a deletion are real changes too.
  elapsed += 60_000;
  await rm(codexFile("c", "codex-c"));
  report("codex", codexFile("c", "codex-c"), "delete");
  await mkdir(cwd("d"));
  report("claude", await writeClaude("d", "claude-d"));
  duringScan = undefined;
  const settled = await scan();
  expect(settled.claudeDirectoriesListed).toBe(1);
  expect(settled.codexDirectoriesListed).toBe(0);
  expect(settled.codexFilesRead).toBe(0);
  expect(settled.counts).toEqual({
    a: { claude: 2, codex: 1 },
    b: { claude: 1, codex: 2 },
    c: { claude: 1 },
    d: { claude: 1 },
  });
});

it.each(["codex", "claude"] as const)(
  "drops only the %s enumeration when its watcher restarts between attempts",
  async (moved) => {
    duringScan = async () =>
      report("claude", claudeFile("b", "claude-b"), "modify");
    await scan();

    // Neither store reports its change; only a new epoch can reveal one.
    await writeClaude("a", "claude-unreported");
    await writeCodex("a", "codex-unreported");
    epochs[moved] = 2;
    const discarded = await scan();
    expect(discarded.counts.a).toEqual({
      claude: moved === "claude" ? 2 : 1,
      codex: moved === "codex" ? 2 : 1,
    });
    if (moved === "codex") {
      expect(discarded.claudeDirectoriesListed).toBe(1);
      expect(discarded.codexFilesRead).toBe(4);
    } else {
      expect(discarded.claudeDirectoriesListed).toBeGreaterThan(3);
      expect(discarded.codexFilesRead).toBe(0);
    }
  },
);

it("rediscovers the catalog once per watcher restart, not once per attempt", async () => {
  await scan();
  expect(invalidateCatalog).not.toHaveBeenCalled();

  await writeCodex("a", "codex-unreported");
  epochs.codex = 2;
  duringScan = async () =>
    report("claude", claudeFile("b", "claude-b"), "modify");
  const discarded = await scan();
  expect(discarded.counts.a).toEqual({ claude: 1, codex: 2 });
  const invalidations = invalidateCatalog.mock.calls.length;
  expect(invalidations).toBeGreaterThan(0);

  await scan();
  duringScan = undefined;
  const settled = await scan();
  expect(settled.counts).toEqual(discarded.counts);
  expect(settled.claudeDirectoriesListed).toBe(1);
  expect(settled.codexFilesRead).toBe(0);
  expect(invalidateCatalog).toHaveBeenCalledTimes(invalidations);
});

it("rereads an unwatched Claude store on every handover", async () => {
  epochs.claude = null;
  duringScan = async () => report("codex", codexFile("b", "codex-b"), "modify");
  await scan();
  await writeClaude("a", "claude-unreported");
  const retried = await scan();
  expect(retried.counts.a).toEqual({ claude: 2, codex: 1 });
  expect(retried.codexFilesRead).toBeLessThanOrEqual(1);
});

it.each([false, true])(
  "rereads a Claude change still queued when another change invalidates (Codex watcher restarts: %s)",
  async (codexRestarts) => {
    // No launch folder yet, so discovery cannot place this session.
    const file = claudeFile("d", "claude-d");
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, `${JSON.stringify({ type: "summary" })}\n`);
    await mkdir(cwd("d"));
    expect((await scan()).counts).not.toHaveProperty("d");

    // Accepted facts take the append for a point update; the creation then
    // discards that update in the same turn, before it can be applied.
    await writeClaude("d", "claude-d");
    const created = await writeClaude("a", "claude-a2");
    if (codexRestarts) epochs.codex = 2;
    report("claude", file, "modify");
    report("claude", created);

    const next = await scan();
    expect(next.counts.a).toEqual({ claude: 2, codex: 1 });
    expect(next.counts.d).toEqual({ claude: 1 });
    // Exactly the two changed directories, not the whole store.
    expect(next.claudeDirectoriesListed).toBe(2);
  },
);

it("warns about a slow discovery with its discarded handovers and no paths", async () => {
  const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
  const slow = () =>
    warn.mock.calls
      .map(([fields]) => fields as unknown as Record<string, unknown>)
      .filter((fields) => fields?.event === "project_scanner_slow");
  const now = performance.now.bind(performance);
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);

  let busy = true;
  duringScan = async () => {
    elapsed += 60_000;
    if (busy) report("claude", claudeFile("a", "claude-a"), "modify");
  };
  await scan();
  await scan();
  busy = false;
  await scan();
  expect(slow()).toEqual(
    [
      { handoverDiscards: 1, accepted: false },
      { handoverDiscards: 2, accepted: false },
      { handoverDiscards: 2, accepted: true },
    ].map((expected) => ({
      event: "project_scanner_slow",
      durationMs: expect.any(Number),
      observeMs: expect.any(Number),
      handover: "first-observed",
      projectCount: 3,
      ...expected,
    })),
  );
  for (const fields of slow())
    expect(fields.durationMs).toBeGreaterThanOrEqual(60_000);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(root);

  // Acceptance ends the streak.
  warn.mockClear();
  report("claude", claudeFile("a", "claude-a"), "create");
  await scan();
  expect(slow()).toEqual([
    expect.objectContaining({ handover: "none", handoverDiscards: 0 }),
  ]);
});
