import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.js";
import { encodeProjectId } from "../../src/projects/paths.js";
import { ProjectWorktreeLinks } from "../../src/projects/project-worktree-links.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { WorktreeProjectFolding } from "../../src/projects/worktree-project-folding.js";
import { createLocalResourcePathPolicy } from "../../src/routes/local-resource-policy.js";
import type { Project } from "../../src/supervisor/types.js";
import {
  addWorktree,
  createRepository,
} from "../utils/git-worktree-fixture.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";

/** Projects as file discovery finds them, filed by the links on disk. */
let root: string;
let main: string;
let worktree: string;
let links: ProjectWorktreeLinks;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-worktree-folding-")));
  main = await createRepository(join(root, "project"));
  worktree = await addWorktree(main, join(root, "project-fix"), "fix");
  links = new ProjectWorktreeLinks(
    openTestDiscoveryDatabase(join(root, "data")),
  );
});

afterEach(async () => {
  closeTestDiscoveryDatabases();
  await rm(root, { recursive: true, force: true });
});

let written = 0;
const sessionId = () =>
  `11111111-1111-4111-8111-${String(++written).padStart(12, "0")}`;

async function writeClaude(cwd: string, projectsDir = join(root, "claude")) {
  const dir = join(projectsDir, claudeCwdProjectDirectory(cwd));
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${sessionId()}.jsonl`),
    `${JSON.stringify({ type: "user", cwd, message: { content: "hi" } })}\n`,
  );
  return dir;
}

async function writeCodex(cwd: string) {
  const dir = join(root, "codex", "2026", "11", "01");
  await mkdir(dir, { recursive: true });
  const id = sessionId();
  const timestamp = "2026-11-01T00:00:00.000Z";
  await writeFile(
    join(dir, `rollout-2026-11-01T00-00-00-${id}.jsonl`),
    `${JSON.stringify({ type: "session_meta", timestamp, payload: { id, cwd, timestamp } })}\n`,
  );
}

function scan(
  options: Partial<ConstructorParameters<typeof ProjectScanner>[0]> = {},
) {
  return new ProjectScanner({
    projectsDir: join(root, "claude"),
    codexSessionsDir: join(root, "codex"),
    worktreeLinks: links,
    cacheTtlMs: 0,
    ...options,
  });
}
const counts = (projects: readonly Project[]) =>
  Object.fromEntries(
    projects.map(({ path, sessionCount }) => [path, sessionCount]),
  );

it.skipIf(process.platform === "win32")(
  "lists a folder with a backslash in its name apart from the worktree it resembles",
  async () => {
    await mkdir(join(root, "a"));
    const slashed = await addWorktree(main, join(root, "a", "b"), "slashed");
    const backslashed = join(root, "a\\b");
    await mkdir(backslashed);
    await writeCodex(slashed);
    await writeCodex(backslashed);
    const scanner = scan();
    expect(counts(await scanner.listProjects())).toEqual({
      [main]: 1,
      [backslashed]: 1,
    });
    expect(
      await scanner.getProject(encodeProjectId(backslashed)),
    ).toMatchObject({ path: backslashed, sessionCount: 1 });
  },
);

it("counts a worktree's sandboxed sessions once, wherever its folder is listed", async () => {
  await writeClaude(main);
  await writeClaude(worktree);
  const sandbox = await writeClaude(worktree, join(root, "sandbox"));
  const scanner = scan({
    getSandboxSessionDirs: () =>
      new Map([[encodeProjectId(worktree), [sandbox, sandbox]]]),
  });
  expect(counts(await scanner.listProjects())).toEqual({ [main]: 3 });
  expect(await scanner.getProject(encodeProjectId(main))).toMatchObject({
    sessionCount: 3,
  });
  const separate = { [main]: 1, [worktree]: 2 };
  expect(counts(await scanner.listProjects({ worktrees: "separate" }))).toEqual(
    separate,
  );
  expect(counts(await scanner.listFileCatalogProjects())).toEqual(separate);
});

it("settles on a worktree as a folder of its own, whose files are granted apart", async () => {
  await writeClaude(main);
  await writeClaude(worktree);
  const scanner = scan();
  expect(counts(await scanner.listProjects())).toEqual({ [main]: 2 });
  const settled = await scanner.listSettledProjects();
  expect(settled.complete).toBe(true);
  expect(new Set(settled.projects.map(({ path }) => path))).toEqual(
    new Set([main, worktree]),
  );
  const file = join(worktree, "notes.md");
  await writeFile(file, "notes");
  const { settled: checks } = createLocalResourcePathPolicy({
    allowedPaths: [],
    scanner,
  });
  expect(await checks.resolveAllowedFilePath(file)).toMatchObject({ ok: true });
});

it("describes a project known only from its worktree by the worktree's sessions", async () => {
  await writeCodex(worktree);
  expect(await scan().listProjects()).toEqual([
    expect.objectContaining({
      path: main,
      provider: "codex",
      hasCodexSessions: true,
      sessionCountsByProvider: { codex: 1 },
    }),
  ]);
});

it("hides a worktree with its project, in a list and by id", async () => {
  await writeClaude(worktree);
  const metadata = new ProjectMetadataService({ dataDir: join(root, "data") });
  await metadata.initialize();
  const scanner = scan({ projectMetadataService: metadata });
  const id = encodeProjectId(worktree);
  expect(await scanner.getProject(id)).not.toBeNull();
  await metadata.hideProject(encodeProjectId(main), main);
  scanner.invalidateCache();
  expect(await scanner.getProject(id)).toBeNull();
  expect(
    (await scanner.listProjects({ worktrees: "separate" })).map((p) => p.path),
  ).not.toContain(worktree);
});

it("checks overlapping lists together, not once each", async () => {
  const later = await addWorktree(main, join(root, "project-later"), "later");
  let checks = 0;
  const folding = new WorktreeProjectFolding({
    links,
    mayFold: () => {
      checks++;
      return true;
    },
    registered: () => {
      throw new Error("lists nothing");
    },
  });
  const sweeps = [folding.sweep([{ path: worktree }])];
  await Promise.resolve();
  await Promise.resolve();
  for (let i = 0; i < 20; i++)
    sweeps.push(folding.sweep([{ path: worktree }, { path: later }]));
  await Promise.all(sweeps);
  expect(folding.needsSweep([{ path: worktree }, { path: later }])).toBe(false);
  expect(links.worktreesOf(encodeProjectId(main))).toEqual([worktree, later]);
  // The first asks about one worktree, the one that serves the rest about two.
  expect(checks).toBe(3);
});
