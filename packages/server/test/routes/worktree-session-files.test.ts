import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FileOwnerResponse,
  type GitFileProjectionManifest,
  type ProjectPathLinkTarget,
  type StoredToolResultMedia,
  type ToolResultMedia,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.js";
import { PublicShareService } from "../../src/services/PublicShareService.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import { createApp } from "../setup/create-app.js";
import {
  addWorktree,
  createRepository,
  git,
} from "../utils/git-worktree-fixture.js";

/**
 * Files a worktree's session names, through the whole app. The session is
 * listed under the main project, whose checkout holds other bytes at the same
 * relative path. topics/project-paths.md § Files opened from a worktree's
 * session.
 */
const IN_MAIN = "11111111-1111-4111-8111-111111111111";
const IN_TREE = "22222222-2222-4222-8222-222222222222";
const SHARED = "packages/app/a.txt";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let root: string;
let main: string;
let worktree: string;
let shares: PublicShareService;
let request: (
  path: string,
  body?: object,
  method?: string,
) => Promise<Response>;
let stop: () => Promise<void>;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-worktree-files-")));
  main = await createRepository(join(root, "project"));
  worktree = await addWorktree(main, join(root, "project-feature"), "feature");
  await writeFile(join(main, SHARED), "main bytes\n");
  await writeFile(join(main, "only-main.md"), "main bytes\n");
  await git(main, "commit", "-qam", "main moves on");
  await writeFile(join(worktree, SHARED), "tree bytes\n");
  await writeFile(join(worktree, "only-tree.md"), "tree bytes\n");
  await writeFile(join(worktree, "shot.png"), PNG);
});

afterEach(async () => {
  await stop?.();
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** No punctuation touches the absolute path, or it might not end there. */
const said = () =>
  `See ${SHARED}, only-tree.md, only-main.md and ${join(worktree, "only-tree.md")} today`;

const says = (text = said()) => [
  { type: "user", uuid: "asked", content: text },
  { type: "assistant", uuid: "answered", content: [{ type: "text", text }] },
];

async function writeSession(
  sessionId: string,
  cwd: string,
  rows: { type: string; uuid: string; content: unknown }[] = says(),
  agentId?: string,
) {
  const dir = join(
    root,
    "claude",
    claudeCwdProjectDirectory(cwd),
    ...(agentId ? [sessionId, "subagents"] : []),
  );
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, agentId ? `agent-${agentId}.jsonl` : `${sessionId}.jsonl`),
    rows
      .map(({ type, uuid, content }, index) =>
        JSON.stringify({
          type,
          uuid,
          parentUuid: rows[index - 1]?.uuid ?? null,
          sessionId,
          cwd,
          timestamp: "2026-11-01T00:00:00.000Z",
          ...(agentId ? { agentId, isSidechain: true } : {}),
          message: { role: type, content },
        }),
      )
      .join("\n") + "\n",
  );
}

async function startServer() {
  const dataDir = join(root, "data");
  const storage = new DiscoverySqliteService({
    dataDir,
    probeNetworkFilesystem: () => undefined,
  });
  const sessionMetadataService = new SessionMetadataService({
    dataDir,
    database: storage.getDatabase(),
  });
  await sessionMetadataService.initialize();
  const projectMetadataService = new ProjectMetadataService({ dataDir });
  await projectMetadataService.initialize();
  shares = new PublicShareService({ dataDir });
  await shares.initialize();
  const serverSettingsService = new ServerSettingsService({ dataDir });
  await serverSettingsService.initialize();
  await serverSettingsService.updateSettings({ publicSharesEnabled: true });
  const app = createApp({
    dataDir,
    projectsDir: join(root, "claude"),
    getCatalogFamilies: () => ["claude"],
    sessionMetadataService,
    projectMetadataService,
    publicShareService: shares,
    serverSettingsService,
    discoverySqlite: storage,
    projectScanCacheTtlMs: 0,
  });
  stop = async () => {
    await app.supervisor.stopBackgroundTasks();
    app.stopNotifications();
    await app.disposeSessionReaders();
    storage.close();
  };
  request = async (path, body, method = body ? "POST" : "GET") =>
    app.app.request(path, {
      method,
      headers: { "Content-Type": "application/json", "X-Yep-Anywhere": "true" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  await request("/api/projects");
}

const raw = (folder: string, path: string) =>
  request(
    `/api/projects/${toUrlProjectId(folder)}/files/raw?path=${encodeURIComponent(path)}`,
  );
const local = (path: string, kind = "local-file") =>
  request(`/api/${kind}?path=${encodeURIComponent(path)}`);
const owner = async (path: string) =>
  (
    (await (
      await request(
        `/api/projects/${toUrlProjectId(main)}/file-owner?path=${encodeURIComponent(path)}`,
      )
    ).json()) as FileOwnerResponse
  ).owner;

interface Row {
  uuid: string;
  _projectPathLinks?: ProjectPathLinkTarget[];
  message: { content: string | Array<{ _html?: string }> };
}
/** The files one message links: a prompt's as named, an answer's by path. */
async function links(uuid: "asked" | "answered", path: string, body?: object) {
  const response = await request(path, body);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const { messages } = JSON.parse(text) as { messages: Row[] };
  const row = messages.find((message) => message.uuid === uuid)!;
  const { content } = row.message;
  return typeof content === "string"
    ? (row._projectPathLinks ?? []).map(({ filePath }) => filePath)
    : [...(content[0]?._html ?? "").matchAll(/data-ya-path="([^"]+)"/g)].map(
        (match) => match[1],
      );
}
/** What the text above names that the worktree has, by path. */
const linkedInTree = () =>
  [SHARED, "only-tree.md", "only-tree.md"].map((name) => join(worktree, name));
const sessionOf = (sessionId: string) =>
  `/api/projects/${toUrlProjectId(main)}/sessions/${sessionId}`;

it("links a worktree session's file names to the worktree's files", async () => {
  await Promise.all([
    writeSession(IN_MAIN, main),
    writeSession(IN_TREE, worktree),
  ]);
  await startServer();
  const session = sessionOf(IN_TREE);
  const inTree = linkedInTree();
  const hydrate = `${session}/messages/hydrate`;
  // The main checkout's own file is not found from here.
  expect(await links("answered", session)).toEqual(inTree);
  expect(
    await links("answered", hydrate, { messageIds: ["answered"] }),
  ).toEqual(inTree);
  expect(await links("asked", session)).toEqual([
    SHARED,
    "only-tree.md",
    join(worktree, "only-tree.md"),
  ]);
  // Its project's own session names the main checkout's.
  expect(await links("answered", sessionOf(IN_MAIN))).toEqual([
    join(main, SHARED),
    join(main, "only-main.md"),
    join(worktree, "only-tree.md"),
  ]);

  expect(await (await raw(worktree, SHARED)).text()).toBe("tree bytes\n");
  expect(await (await raw(main, SHARED)).text()).toBe("main bytes\n");
  expect((await raw(worktree, "only-main.md")).status).toBe(404);
});

it("links a subagent's file names to its session's worktree", async () => {
  await writeSession(IN_TREE, worktree);
  await writeSession(IN_TREE, worktree, says(), "a1b2c3");
  await startServer();
  const agent = `${sessionOf(IN_TREE)}/agents/a1b2c3`;
  expect(await links("answered", agent)).toEqual(linkedInTree());
  const { worktreePath } = (await (await request(agent)).json()) as {
    worktreePath?: string;
  };
  expect(worktreePath).toBe(worktree);
});

it("links Conversation View's file names to the worktree, hidden rows included", async () => {
  await writeSession(IN_TREE, worktree, [
    { type: "user", uuid: "asked", content: "Which file changed?" },
    {
      type: "assistant",
      uuid: "ran",
      content: [
        {
          type: "tool_use",
          id: "call-1",
          name: "Bash",
          input: { command: "cat docs/tree-notes.md docs/main-notes.md" },
        },
      ],
    },
    {
      type: "user",
      uuid: "output",
      content: [{ type: "tool_result", tool_use_id: "call-1", content: "ok" }],
    },
    {
      type: "assistant",
      uuid: "answered",
      content: [
        { type: "text", text: `${said()} and tree-notes.md, main-notes.md` },
      ],
    },
  ]);
  for (const [folder, name] of [
    [main, "main-notes.md"],
    [worktree, "tree-notes.md"],
  ] as const) {
    await mkdir(join(folder, "docs"));
    await writeFile(join(folder, "docs", name), "notes\n");
  }
  await startServer();
  const view = `${sessionOf(IN_TREE)}?view=conversation`;
  expect(await links("answered", view)).toEqual(
    expect.arrayContaining(linkedInTree()),
  );
  const { messages } = (await (await request(view)).json()) as {
    messages: Array<{
      uuid: string;
      message: { content: Array<{ input?: Record<string, unknown> }> };
    }>;
  };
  const call = messages.find(({ uuid }) => uuid === "ran")!;
  // Only the path a later bare filename asks for, and only the worktree's.
  expect(call.message.content[0]!.input).toMatchObject({
    _projectPathLinks: [
      { text: "docs/tree-notes.md", filePath: "docs/tree-notes.md" },
    ],
  });
});

it("serves an image a worktree session viewed under the project that lists it", async () => {
  await writeSession(IN_TREE, worktree, [
    { type: "user", uuid: "asked", content: "Look at it" },
    {
      type: "assistant",
      uuid: "looked",
      content: [
        {
          type: "tool_use",
          id: "call-1",
          name: "view_image",
          input: { path: "shot.png" },
        },
      ],
    },
    {
      type: "user",
      uuid: "output",
      content: [{ type: "tool_result", tool_use_id: "call-1", content: "ok" }],
    },
  ]);
  await startServer();
  const response = await request(sessionOf(IN_TREE));
  const { messages } = (await response.json()) as {
    messages: Array<{ toolResultMedia?: ToolResultMedia[] }>;
  };
  const [media] = messages.flatMap((row) => row.toolResultMedia ?? []);
  expect(media).toMatchObject({ state: "stored", mimeType: "image/png" });
  const image = await request(
    `${sessionOf(IN_TREE)}/media/${(media as StoredToolResultMedia).id}`,
  );
  expect(image.status).toBe(200);
  expect(Buffer.from(await image.arrayBuffer())).toEqual(PNG);
});

it("opens every worktree of a project known only by one of them", async () => {
  const sibling = await addWorktree(main, join(root, "project-other"), "other");
  await writeFile(join(sibling, SHARED), "sibling bytes\n");
  await writeSession(IN_TREE, worktree);
  await startServer();

  for (const [folder, bytes] of [
    [worktree, "tree bytes\n"],
    [sibling, "sibling bytes\n"],
    [main, "main bytes\n"],
  ] as const) {
    const file = join(folder, SHARED);
    expect(await (await raw(folder, SHARED)).text(), folder).toBe(bytes);
    expect(await (await local(file)).text(), folder).toBe(bytes);
    expect(await owner(file)).toEqual({
      projectId: toUrlProjectId(folder),
      projectPath: folder,
      relativePath: SHARED,
    });
  }
});

it("opens a worktree no session has listed, the same through every address", async () => {
  await writeSession(IN_MAIN, main);
  await startServer();
  const file = join(worktree, SHARED);

  expect(await (await raw(worktree, SHARED)).text()).toBe("tree bytes\n");
  expect(await (await raw(main, file)).text()).toBe("tree bytes\n");
  expect(await (await local(file)).text()).toBe("tree bytes\n");
  const image = await local(join(worktree, "shot.png"), "local-image");
  expect(Buffer.from(await image.arrayBuffer())).toEqual(PNG);
  expect(await owner(file)).toEqual({
    projectId: toUrlProjectId(worktree),
    projectPath: worktree,
    relativePath: SHARED,
  });
  expect(await owner(join(main, SHARED))).toMatchObject({
    projectId: toUrlProjectId(main),
  });

  const listing = await request(
    `/api/projects/${toUrlProjectId(worktree)}/files/list?path=`,
  );
  expect(await listing.text()).toContain("only-tree.md");
});

it("reports the worktree's own changes and commit", async () => {
  await writeSession(IN_MAIN, main);
  await startServer();
  const projections = async (folder: string) =>
    (await (
      await request(
        `/api/projects/${toUrlProjectId(folder)}/git/file-projections`,
      )
    ).json()) as GitFileProjectionManifest;
  const [tree, own] = [await projections(worktree), await projections(main)];
  expect(tree.worktreeFiles.map(({ path }) => path)).toContain(SHARED);
  expect(own.worktreeFiles.map(({ path }) => path)).not.toContain(SHARED);
  expect(tree.headSha).not.toBe(own.headSha);

  const diff = await request(
    `/api/projects/${toUrlProjectId(worktree)}/git/file-projection-diff`,
    { path: SHARED, mode: "worktree" },
  );
  expect(await diff.text()).toContain("tree bytes");
});

it("opens no folder that only looks like a worktree of a project", async () => {
  await writeSession(IN_MAIN, main);
  await startServer();
  const refused = async (folder: string) => {
    const file = join(folder, SHARED);
    for (const response of [
      await raw(folder, SHARED),
      await raw(main, file),
      await local(file),
      await request(
        `/api/projects/${toUrlProjectId(folder)}/git/file-projections`,
      ),
    ]) {
      expect(response.ok, folder).toBe(false);
      expect(await response.text()).not.toContain("private");
    }
    expect((await owner(file).catch(() => null)) ?? null).toBeNull();
  };
  const make = async (folder: string) => {
    await mkdir(join(folder, "packages", "app"), { recursive: true });
    await writeFile(join(folder, SHARED), "private\n");
    return folder;
  };

  await refused(await make(join(root, "project-notes")));
  // Its .git file names the repository, which does not name it back.
  const forged = await make(join(root, "project-forged"));
  await writeFile(
    join(forged, ".git"),
    `gitdir: ${join(main, ".git", "worktrees", "project-feature")}\n`,
  );
  await refused(forged);
  // A real worktree, of a repository that is no project here.
  const other = await createRepository(join(root, "other"));
  const foreign = await addWorktree(other, join(root, "other-fix"), "fix");
  await writeFile(join(foreign, SHARED), "private\n");
  await refused(foreign);
  // A project id is judged as written, so it must be the folder's real path.
  await symlink(worktree, join(root, "alias"));
  expect((await raw(join(root, "alias"), SHARED)).status).toBe(404);

  // A real one of a project that is no longer shown.
  expect((await raw(worktree, SHARED)).status).toBe(200);
  const hidden = await request(
    `/api/projects/${toUrlProjectId(main)}`,
    undefined,
    "DELETE",
  );
  expect(hidden.status).toBe(200);
  expect((await raw(worktree, SHARED)).status).toBe(404);
  expect((await local(join(worktree, SHARED))).ok).toBe(false);
});

it("never answers for a deleted worktree with the main checkout's file", async () => {
  await Promise.all([
    writeSession(IN_MAIN, main),
    writeSession(IN_TREE, worktree),
  ]);
  await startServer();
  await rm(worktree, { recursive: true });

  for (const uuid of ["asked", "answered"] as const)
    expect(await links(uuid, sessionOf(IN_TREE)), uuid).toEqual([]);
  expect((await raw(worktree, SHARED)).status).toBe(404);
  const absolute = await local(join(worktree, SHARED));
  expect(absolute.ok).toBe(false);
});

it("gives a public share neither the worktree's files nor its path", async () => {
  await Promise.all([
    writeSession(IN_MAIN, main),
    writeSession(IN_TREE, worktree),
  ]);
  await startServer();
  const { secret } = await shares.createShare({
    mode: "live",
    title: "Shared",
    source: {
      projectId: toUrlProjectId(main),
      sessionId: IN_TREE,
      provider: "claude",
    },
  });
  const response = await request(`/public-api/shares/${secret}`);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const shared = JSON.parse(text) as { session: { worktreePath?: string } };
  expect(shared.session.worktreePath).toBeUndefined();
  expect(text).not.toContain(toUrlProjectId(worktree));
  for (const path of [SHARED, "only-tree.md", join(worktree, "only-tree.md")]) {
    const file = await request(
      `/public-api/shares/${secret}/files/raw?path=${encodeURIComponent(path)}`,
    );
    expect(await file.text(), path).not.toContain("tree bytes");
  }
});
