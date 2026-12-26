import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { posix } from "node:path";
import {
  type GitDiffResult,
  type GitPushResult,
  type GitStatusInfo,
  type GitWorktreeSubscriptionEvent,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppResult } from "../../src/app.js";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import { canonicalizeProjectPath } from "../../src/projects/paths.js";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.js";
import { ProjectGlossarySubscriptionManager } from "../../src/projects/projectGlossarySubscriptionManager.js";
import { ProjectWorktreeSubscriptionManager } from "../../src/projects/projectWorktreeSubscriptionManager.js";
import { folderInWorktree } from "../../src/projects/repository-worktrees.js";
import { createApp } from "../setup/create-app.js";
import {
  addWorktree,
  createRepository,
  git,
} from "../utils/git-worktree-fixture.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";

/**
 * Source Control in the linked worktrees of a project, through the whole app
 * and on real repositories. topics/source-control.md § Worktree switcher.
 */
const FILE = "packages/app/a.txt";
/** Keeps every path as the server spells it, on Windows too. */
const { join } = posix;

let root: string;
let main: string;
let app: AppResult;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  root = canonicalizeProjectPath(
    await realpath(await mkdtemp(join(tmpdir(), "ya-sc-worktrees-"))),
  );
  main = await createRepository(join(root, "project"));
  const dataDir = join(root, "data");
  const sessionMetadataService = createTestSessionMetadataService(dataDir);
  await sessionMetadataService.initialize();
  const projectMetadataService = new ProjectMetadataService({ dataDir });
  await projectMetadataService.initialize();
  app = createApp({
    dataDir,
    projectsDir: join(root, "claude"),
    getCatalogFamilies: () => ["claude"],
    sessionMetadataService,
    projectMetadataService,
    projectScanCacheTtlMs: 0,
  });
});

afterEach(async () => {
  await app.supervisor.stopBackgroundTasks();
  app.stopNotifications();
  await app.disposeSessionReaders();
  closeTestDiscoveryDatabases();
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function request(path: string, body?: object, method?: string) {
  return app.app.request(path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { "Content-Type": "application/json", "X-Yep-Anywhere": "true" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
const gitRoute = (folder: string, path = "", body?: object) =>
  request(`/api/projects/${toUrlProjectId(folder)}/git${path}`, body);

async function addProject(path: string) {
  expect((await request("/api/projects", { path })).ok).toBe(true);
}

async function status(folder: string): Promise<GitStatusInfo> {
  const response = await gitRoute(folder, "?fresh=1");
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as GitStatusInfo;
}

const entry = (path: string, name: string, branch: string | null) => ({
  projectId: toUrlProjectId(path),
  path,
  name,
  branch,
  isMain: path === main,
});

it("lists a repository's trees the same from each of them, until one is left", async () => {
  await addProject(main);
  expect(await status(main)).not.toHaveProperty("worktrees");

  const later = await addWorktree(main, join(root, "z-fix"), "a-branch");
  const earlier = await addWorktree(main, join(root, "a-fix"), "z-branch");
  await git(later, "checkout", "-q", "--detach");
  const expected = [
    entry(main, "project", "main"),
    entry(earlier, "a-fix", "z-branch"),
    entry(later, "z-fix", null),
  ];
  for (const folder of [main, earlier, later])
    expect((await status(folder)).worktrees, folder).toEqual(expected);

  await rm(later, { recursive: true });
  expect((await status(main)).worktrees).toHaveLength(2);
  await rm(earlier, { recursive: true });
  expect(await status(main)).not.toHaveProperty("worktrees");
});

it("keeps a subfolder project's place in every tree that has it", async () => {
  const tree = await addWorktree(main, join(root, "project-fix"), "fix");
  const without = await addWorktree(main, join(root, "project-old"), "old");
  await rm(join(without, "packages"), { recursive: true });
  const project = join(main, "packages", "app");
  await addProject(project);

  const { worktrees } = await status(project);
  expect(worktrees).toEqual([
    { ...entry(project, "project", "main"), isMain: true },
    entry(join(tree, "packages", "app"), "project-fix", "fix"),
  ]);
  // The matching folder itself can be opened, and lists the same.
  const opened = await status(join(tree, "packages", "app"));
  expect(opened).toMatchObject({ branch: "fix", worktrees });
});

it("lists no subfolder that a link takes into another worktree", async () => {
  const project = join(main, "packages", "app");
  const linked = await addWorktree(main, join(root, "project-a"), "a");
  const real = await addWorktree(main, join(root, "project-b"), "b");
  const link = join(linked, "packages", "app");
  await rm(link, { recursive: true });
  await symlink(
    join(real, "packages", "app"),
    link,
    process.platform === "win32" ? "junction" : "dir",
  );
  await addProject(project);

  expect((await status(project)).worktrees?.map(({ path }) => path)).toEqual([
    project,
    join(real, "packages", "app"),
  ]);
  expect((await gitRoute(link)).status).toBe(404);
});

it("spells a worktree's folder as discovery does", () => {
  expect(folderInWorktree("c:\\w\\feat", "packages\\app", "win32")).toBe(
    "C:/w/feat/packages/app",
  );
  // Elsewhere a backslash is part of a folder's name.
  expect(folderInWorktree("/w/fe\\at", "a\\b/app", "linux")).toBe(
    "/w/fe\\at/a\\b/app",
  );
});

it("lists nothing for a bare repository's worktrees", async () => {
  const bare = join(root, "bare.git");
  await git(root, "clone", "-q", "--bare", main, bare);
  const one = await addWorktree(bare, join(root, "bare-one"), "one");
  await addWorktree(bare, join(root, "bare-two"), "two");
  await addProject(one);
  const result = await status(one);
  expect(result.branch).toBe("one");
  expect(result).not.toHaveProperty("worktrees");
});

it("runs every Source Control request in a worktree no scan has listed", async () => {
  await git(root, "clone", "-q", "--bare", main, join(root, "origin.git"));
  await git(main, "remote", "add", "origin", join(root, "origin.git"));
  const tree = await addWorktree(main, join(root, "project-fix"), "fix");
  await writeFile(join(tree, "committed.txt"), "committed\n");
  await git(tree, "add", "-A");
  await git(tree, "commit", "-q", "-m", "only on fix");
  await writeFile(join(tree, FILE), "tree bytes\n");
  await addProject(main);

  const own = await status(tree);
  expect(own.branch).toBe("fix");
  expect(own.files.map(({ path }) => path)).toEqual([FILE]);
  expect((await status(main)).files).toEqual([]);
  const diff = await gitRoute(tree, "/diff", {
    path: FILE,
    staged: false,
    status: "M",
  });
  expect(((await diff.json()) as GitDiffResult).diffHtml).toContain(
    "tree bytes",
  );
  for (const [path, body] of [
    ["/working-tree-files"],
    ["/untracked-files"],
    ["/commits"],
    ["/integration-options"],
    ["/check-remote", {}],
  ] as const) {
    const response = await gitRoute(tree, path, body);
    expect(response.status, `${path} ${await response.text()}`).toBe(200);
  }

  // Push publishes the worktree's branch, not the main checkout's.
  const push = (await (
    await gitRoute(tree, "/push", {})
  ).json()) as GitPushResult;
  expect(push, push.detail).toMatchObject({
    status: "published",
    gitStatus: { branch: "fix", upstream: "origin/fix" },
  });
  const pull = await gitRoute(tree, "/pull", {});
  expect(await pull.json()).toMatchObject({
    status: "pulled",
    gitStatus: { branch: "fix" },
  });
});

async function watch(folder: string): Promise<string[]> {
  const manager = new ProjectWorktreeSubscriptionManager({
    scanner: app.scanner,
  });
  const events: GitWorktreeSubscriptionEvent[] = [];
  const subscription = manager.subscribe(
    toUrlProjectId(folder),
    { tracked: true, untracked: true, ignored: false },
    (event) => events.push(event),
  );
  try {
    await subscription.ready;
  } finally {
    subscription.release();
    manager.dispose();
  }
  const [snapshot] = events;
  if (snapshot?.type !== "git-worktree-snapshot")
    throw new Error("No snapshot");
  return snapshot.files.map(({ path }) => path);
}

it("watches an unlisted worktree live, and refuses look-alikes everywhere", async () => {
  const tree = await addWorktree(main, join(root, "project-fix"), "fix");
  await writeFile(join(tree, "only-tree.txt"), "new\n");
  await addProject(main);
  expect(await watch(tree)).toContain("only-tree.txt");

  const refused = async (folder: string) => {
    for (const [path, body] of [
      [""],
      ["/working-tree-files"],
      ["/integration-options"],
      ["/diff", { path: FILE, staged: false, status: "M" }],
      ["/check-remote", {}],
      ["/pull", {}],
      ["/push", {}],
    ] as const)
      expect((await gitRoute(folder, path, body)).status, folder + path).toBe(
        404,
      );
    await expect(watch(folder), folder).rejects.toThrow("Project not found");
  };
  const sibling = join(root, "project-notes");
  await mkdir(sibling);
  await refused(sibling);
  // Its .git file names the repository, which does not name it back.
  const forged = join(root, "project-forged");
  await mkdir(forged);
  await writeFile(
    join(forged, ".git"),
    `gitdir: ${join(main, ".git", "worktrees", "project-fix")}\n`,
  );
  await refused(forged);
  expect((await status(main)).worktrees?.map(({ path }) => path)).toEqual([
    main,
    tree,
  ]);

  const hidden = await request(
    `/api/projects/${toUrlProjectId(main)}`,
    undefined,
    "DELETE",
  );
  expect(hidden.status).toBe(200);
  await refused(tree);
});

async function watchGlossary(folder: string): Promise<void> {
  const manager = new ProjectGlossarySubscriptionManager({
    scanner: app.scanner,
    glossaryIndexService: {
      getObservedGlossaryPaths: () => [],
      invalidateProject: () => {},
      onObservationsChanged: () => () => {},
    },
  });
  const subscription = manager.subscribe(toUrlProjectId(folder), () => {});
  try {
    await subscription.ready;
  } finally {
    subscription.release();
    manager.dispose();
  }
}

it("answers 404 for a listed worktree whose folder is gone", async () => {
  const parent = join(root, "trees");
  await mkdir(parent);
  const tree = await addWorktree(main, join(parent, "project-fix"), "fix");
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const dir = join(root, "claude", claudeCwdProjectDirectory(tree));
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${sessionId}.jsonl`),
    `${JSON.stringify({
      type: "user",
      uuid: "asked",
      parentUuid: null,
      sessionId,
      cwd: tree,
      timestamp: "2026-11-01T00:00:00.000Z",
      message: { role: "user", content: "Hello" },
    })}\n`,
  );
  await request("/api/projects");
  // Known only by its worktree's session, the project still owns the list.
  expect((await status(tree)).worktrees).toEqual([
    entry(main, "project", "main"),
    entry(tree, "project-fix", "fix"),
  ]);
  const routes = [
    "?fresh=1",
    // Shares the read above, made while the folder was there.
    "",
    "/commits",
    "/untracked-folder?path=new/",
    "/working-tree-files",
    "/integration-options",
  ];
  await watchGlossary(tree);

  // A folder that cannot be read is not a missing one.
  // Windows has no such mode, and root reads the folder anyway.
  if (
    process.platform !== "win32" &&
    typeof process.getuid === "function" &&
    process.getuid() !== 0
  ) {
    await chmod(parent, 0);
    try {
      expect((await gitRoute(tree, "?fresh=1")).status).toBe(500);
      await expect(watch(tree)).rejects.toThrow("EACCES");
      await expect(watchGlossary(tree)).rejects.toThrow("EACCES");
    } finally {
      await chmod(parent, 0o755);
    }
  }

  await rm(tree, { recursive: true });
  for (const path of routes)
    expect((await gitRoute(tree, path)).status, path).toBe(404);
  await expect(watch(tree)).rejects.toThrow("Project not found");
  await expect(watchGlossary(tree)).rejects.toThrow("Project not found");
});
