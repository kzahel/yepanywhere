import { randomUUID } from "node:crypto";
import {
  mkdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GitStatusInfo,
  type ToolResultMedia,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppResult } from "../../src/app.js";
import { AuthService } from "../../src/auth/AuthService.js";
import { LimitedUsersService } from "../../src/auth/LimitedUsersService.js";
import { SESSION_COOKIE_NAME } from "../../src/auth/routes.js";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { ScriptedClaudeProvider } from "../support/scripted-provider.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.js";
import { createApp } from "../setup/create-app.js";
import {
  addWorktree,
  createRepository,
} from "../utils/git-worktree-fixture.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
  seedSavedMetadata,
} from "../utils/session-metadata-database.js";

/**
 * A limited user adds a project under the directory the superuser gave them
 * and can then use it, through the whole app rather than the route alone; and
 * a symbolic link under that directory cannot carry the project outside it.
 * topics/limited-users.md § Delivery v1 — Project creation.
 */
describe("a limited user's project creation through the app", () => {
  let testDir: string;
  let root: string;
  let outside: string;
  let instance: AppResult;
  let limitedUsersService: LimitedUsersService;
  let projectMetadataService: ProjectMetadataService;
  let sessionMetadataService: SessionMetadataService;
  let cookie: string;
  let superuserSession: () => Promise<string>;

  beforeEach(async () => {
    testDir = await realpath(tmpdir()).then((base) =>
      join(base, `project-creation-app-${randomUUID()}`),
    );
    const dataDir = join(testDir, "data");
    root = join(testDir, "archer");
    outside = join(testDir, "outside");
    await mkdir(dataDir, { recursive: true });
    await mkdir(root);
    await mkdir(outside);

    const authService = new AuthService({
      dataDir,
      cookieSecret: "project-creation-app-secret",
    });
    await authService.initialize();
    await authService.enableAuth("superuser-password");
    cookie = `${SESSION_COOKIE_NAME}=${await authService.createSession("archer", "archer")}`;
    superuserSession = () => authService.createSession("superuser");

    limitedUsersService = new LimitedUsersService({ dataDir });
    await limitedUsersService.initialize();
    await limitedUsersService.create({
      username: "archer",
      password: "correct-horse-battery",
      projectRoot: root,
    });
    const serverSettingsService = new ServerSettingsService({ dataDir });
    await serverSettingsService.initialize();
    await serverSettingsService.updateSettings({ limitedUsersEnabled: true });
    projectMetadataService = new ProjectMetadataService({ dataDir });
    await projectMetadataService.initialize();

    sessionMetadataService = createTestSessionMetadataService(dataDir);
    await sessionMetadataService.initialize();
    instance = createApp({
      sessionMetadataService,
      provider: new ScriptedClaudeProvider(),
      dataDir,
      projectsDir: join(testDir, "claude"),
      getCatalogFamilies: () => ["claude"],
      authService,
      authDisabled: false,
      limitedUsersService,
      serverSettingsService,
      projectMetadataService,
    });
  });

  afterEach(async () => {
    await instance.disposeSessionReaders();
    closeTestDiscoveryDatabases();
    await rm(testDir, { recursive: true, force: true });
  });

  function addProject(path: string, extra: Record<string, unknown> = {}) {
    return instance.app.request("/api/projects", {
      method: "POST",
      headers: {
        Cookie: cookie,
        "X-Yep-Anywhere": "true",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ path, create: true, ...extra }),
    });
  }

  function get(path: string) {
    return instance.app.request(path, {
      headers: { Cookie: cookie, "X-Yep-Anywhere": "true" },
    });
  }

  it("can list, open, and start sessions in the project it just created", async () => {
    const projectPath = join(root, "notes");
    const response = await addProject(projectPath);
    expect(response.status).toBe(200);
    const projectId = toUrlProjectId(projectPath);

    const list = (await (await get("/api/projects")).json()) as {
      projects: Array<{ id: string }>;
    };
    expect(list.projects.map((project) => project.id)).toContain(projectId);
    expect((await get(`/api/projects/${projectId}`)).status).toBe(200);
    await expect(
      instance.authorizeSubscription({
        username: "archer",
        target: { kind: "scoped", projectIds: [projectId], sessionIds: [] },
      }),
    ).resolves.toBe(true);
    // Starting a session is the new-session grant, which the superuser can
    // see and revoke in Settings → Users like any other.
    expect(
      limitedUsersService.getActiveGrants("archer")?.newSessionProjects,
    ).toEqual([projectId]);
  });

  it("may add its own project again", async () => {
    const projectPath = join(root, "notes");
    expect((await addProject(projectPath)).status).toBe(200);

    expect((await addProject(projectPath)).status).toBe(200);
    expect(
      projectMetadataService.getMetadata(toUrlProjectId(projectPath))
        ?.ownerUsername,
    ).toBe("archer");
  });

  it("creates the configured root and nested parents on first creation", async () => {
    await rm(root, { recursive: true });
    const projectPath = join(root, "games", "scooter-race");
    const response = await addProject(projectPath);
    expect(response.status, await response.text()).toBe(200);
    expect((await stat(join(projectPath, ".git"))).isDirectory()).toBe(true);
    expect(
      projectMetadataService.getMetadata(toUrlProjectId(projectPath))
        ?.ownerUsername,
    ).toBe("archer");
  });

  it("creates a folder without a repository when Git is declined", async () => {
    const projectPath = join(root, "sketches");
    const response = await addProject(projectPath, { gitInit: false });
    expect(response.status, await response.text()).toBe(200);
    expect((await stat(projectPath)).isDirectory()).toBe(true);
    await expect(stat(join(projectPath, ".git"))).rejects.toThrow();
    expect(
      (await addProject(join(root, "odd"), { gitInit: "no" })).status,
    ).toBe(400);
  });

  it("rejects missing descendants beneath an escaping symlink before mkdir", async () => {
    await symlink(outside, join(root, "via"));
    expect(
      (await addProject(join(root, "via", "missing", "made"))).status,
    ).toBe(403);
    await expect(stat(join(outside, "missing"))).rejects.toThrow();
  });

  it.each(["before discovery", "during preparation"])(
    "refuses to claim a project registered %s",
    async (timing) => {
      const projectPath = join(root, "shared");
      await mkdir(projectPath);
      const projectId = toUrlProjectId(projectPath);
      expect(await instance.scanner.getProject(projectId)).toBeNull();
      if (timing === "before discovery") {
        await projectMetadataService.addProject(projectId, projectPath);
      } else {
        const getOrCreate = instance.scanner.getOrCreateProject.bind(
          instance.scanner,
        );
        vi.spyOn(instance.scanner, "getOrCreateProject").mockImplementationOnce(
          async (id) => {
            const project = await getOrCreate(id);
            await projectMetadataService.addProject(projectId, projectPath);
            return project;
          },
        );
      }

      expect((await addProject(projectPath)).status).toBe(403);
      expect(
        projectMetadataService.getMetadata(projectId)?.ownerUsername,
      ).toBeUndefined();
      expect(
        limitedUsersService.getActiveGrants("archer")?.newSessionProjects,
      ).toEqual([]);
    },
  );

  it("refuses to bring back a project the superuser hid", async () => {
    const projectPath = join(root, "retired");
    await mkdir(projectPath);
    const projectId = toUrlProjectId(projectPath);
    await projectMetadataService.addProject(projectId, projectPath);
    await projectMetadataService.hideProject(projectId, projectPath);

    expect((await addProject(projectPath)).status).toBe(403);
    expect(projectMetadataService.isHiddenProjectPath(projectPath)).toBe(true);
  });

  it("refuses a symbolic link under the root that points outside it", async () => {
    const link = join(root, "escape");
    await symlink(outside, link);
    const response = await addProject(link);
    expect(response.status).toBe(403);
    expect(
      limitedUsersService.getActiveGrants("archer")?.newSessionProjects,
    ).toEqual([]);
  });

  it("refuses to create a project through a symlinked parent", async () => {
    await symlink(outside, join(root, "via"));
    const response = await addProject(join(root, "via", "made"));
    expect(response.status).toBe(403);
    await expect(stat(join(outside, "made"))).rejects.toThrow();
  });

  it("refuses a symbolic link even when it points back under the root", async () => {
    await mkdir(join(root, "real"));
    await symlink(join(root, "real"), join(root, "alias"));
    const response = await addProject(join(root, "alias"));
    expect(response.status).toBe(403);
  });

  async function claudeSession(
    sessionId: string,
    cwd: string,
    timestamp = "2026-11-01T00:00:00.000Z",
    content = "hello",
  ) {
    const dir = join(testDir, "claude", claudeCwdProjectDirectory(cwd));
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        type: "user",
        uuid: sessionId,
        parentUuid: null,
        sessionId,
        cwd,
        timestamp,
        message: { role: "user", content },
      })}\n`,
    );
  }
  async function refreshProjects() {
    // Wait out any background scan started before the test wrote to disk
    // (createApp startup or POST /api/projects's scheduled refresh), then
    // force a fresh scan that observes the newly written files.
    await instance.scanner.refreshRetainedProjects();
    instance.scanner.invalidateCache();
    await instance.scanner.refreshRetainedProjects();
  }

  async function listedPaths() {
    const response = await get("/api/projects");
    const { projects } = (await response.json()) as {
      projects: Array<{ path: string }>;
    };
    return new Set(projects.map(({ path }) => path));
  }

  it("adds a worktree as its project when both are under the user's directory", async () => {
    const main = await createRepository(join(root, "game"));
    const worktree = await addWorktree(main, join(root, "game-fix"), "fix");
    const response = await addProject(worktree);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ project: { path: main } });
    expect(limitedUsersService.getActiveGrants("archer")).toMatchObject({
      newSessionProjects: [toUrlProjectId(main)],
    });

    const sessionId = "11111111-1111-4111-8111-111111111111";
    await claudeSession(sessionId, worktree);
    await refreshProjects();
    const { sessions } = (await (
      await get(`/api/projects/${toUrlProjectId(main)}/sessions`)
    ).json()) as { sessions: unknown[] };
    expect(sessions).toEqual([
      expect.objectContaining({ id: sessionId, worktreePath: worktree }),
    ]);
    expect(
      (await get(`/api/projects/${toUrlProjectId(main)}/sessions/${sessionId}`))
        .status,
    ).toBe(200);
  });

  it("reads through a worktree's session only the folders the user may use", async () => {
    const main = await createRepository(join(outside, "team"));
    const worktree = await addWorktree(main, join(outside, "team-fix"), "fix");
    const mainId = toUrlProjectId(main);
    await writeFile(join(worktree, "secret.txt"), "only in the worktree\n");
    await writeFile(join(main, "shared.txt"), "in the project\n");
    const sandboxTmp = join(
      testDir,
      "data",
      "session-sandboxes",
      "state",
      "tmp",
    );
    await mkdir(sandboxTmp, { recursive: true });
    await writeFile(join(sandboxTmp, "note.txt"), "in the sandbox\n");
    const plain = "11111111-1111-4111-8111-111111111111";
    const sandboxed = "22222222-2222-4222-8222-222222222222";
    const launched = "33333333-3333-4333-8333-333333333333";
    const all = [plain, launched, sandboxed];
    for (const sessionId of all) await claudeSession(sessionId, worktree);
    await refreshProjects();
    // The superuser's own list is what files the worktree.
    expect(
      sessionMetadataService.worktreeLinks.owningProjectId(
        toUrlProjectId(worktree),
      ),
    ).toBe(mainId);
    // One YA ran in the worktree before it was filed, one it ran there since,
    // and one in a sandbox around it.
    await seedSavedMetadata(sessionMetadataService, plain, {
      workingProjectId: toUrlProjectId(worktree),
    });
    await seedSavedMetadata(sessionMetadataService, launched, {
      workingProjectId: mainId,
      worktreePath: worktree,
    });
    await seedSavedMetadata(sessionMetadataService, sandboxed, {
      sandboxLevel: "project-write",
      sandboxStateKey: "state",
      sandboxProjectPath: worktree,
    });
    const grant = (viewProjects: string[]) =>
      limitedUsersService.update("archer", { viewProjects });
    const file = (sessionId: string, path: string) =>
      get(
        `/api/sessions/${sessionId}/local-file?path=${encodeURIComponent(path)}`,
      );

    await grant([mainId]);
    const { sessions } = (await (
      await get(`/api/projects/${mainId}/sessions`)
    ).json()) as { sessions: Array<{ id: string }> };
    expect(new Set(sessions.map(({ id }) => id))).toEqual(new Set(all));
    const shadowedBySandboxTmp =
      main.startsWith("/tmp/") || main.startsWith("/var/tmp/");
    for (const sessionId of all) {
      // The conversation is theirs to read, the folder it ran in is not.
      expect(
        (await get(`/api/projects/${mainId}/sessions/${sessionId}`)).status,
      ).toBe(200);
      const refused = await file(sessionId, join(worktree, "secret.txt"));
      expect([403, 404]).toContain(refused.status);
      expect(await refused.text()).not.toContain("only in the worktree");
      const shared = await file(sessionId, join(main, "shared.txt"));
      if (sessionId === sandboxed && shadowedBySandboxTmp) {
        // The sandbox mounts private /tmp over host /tmp and binds only its
        // worktree back, so a main checkout under /tmp stays hidden from it.
        expect(shared.status).toBe(404);
      } else {
        expect(await shared.text()).toBe("in the project\n");
      }
    }
    expect(await (await file(sandboxed, "/tmp/note.txt")).text()).toBe(
      "in the sandbox\n",
    );

    await grant([mainId, toUrlProjectId(worktree)]);
    for (const sessionId of all) {
      const allowed = await file(sessionId, join(worktree, "secret.txt"));
      expect(await allowed.text()).toBe("only in the worktree\n");
    }
  });

  it("opens a worktree's files only with a grant on its folder", async () => {
    const main = await createRepository(join(outside, "team"));
    const worktree = await addWorktree(main, join(outside, "team-fix"), "fix");
    const mainId = toUrlProjectId(main);
    const treeId = toUrlProjectId(worktree);
    await writeFile(join(worktree, "secret.txt"), "only in the worktree\n");
    await writeFile(join(main, "shared.txt"), "in the project\n");
    const inMain = "11111111-1111-4111-8111-111111111111";
    const inTree = "22222222-2222-4222-8222-222222222222";
    await claudeSession(inMain, main);
    const reads = [
      "files?path=secret.txt",
      "files/raw?path=secret.txt",
      "files/list?path=",
      "git",
      "git/file-projections",
    ];
    const statuses = (projectId: string) =>
      Promise.all(
        reads.map(
          async (read) =>
            (await get(`/api/projects/${projectId}/${read}`)).status,
        ),
      );
    const links = async () => {
      const response = await get(`/api/projects/${mainId}/sessions/${inTree}`);
      const { messages } = (await response.json()) as {
        messages: Array<{ _projectPathLinks?: unknown[] }>;
      };
      return messages.flatMap((message) => message._projectPathLinks ?? []);
    };
    const grant = async (viewProjects: string[]) =>
      limitedUsersService.update("archer", { viewProjects });

    // Neither before a scan lists the worktree, nor after.
    await refreshProjects();
    await grant([mainId]);
    expect(new Set(await statuses(treeId))).toEqual(new Set([404]));
    await claudeSession(inTree, worktree, undefined, "Read secret.txt");
    await refreshProjects();
    expect(new Set(await statuses(treeId))).toEqual(new Set([404]));
    const outsideMain = `/api/projects/${mainId}/files/raw?path=`;
    for (const path of [join(worktree, "secret.txt"), "../team-fix/secret.txt"])
      expect((await get(outsideMain + encodeURIComponent(path))).ok, path).toBe(
        false,
      );
    // The conversation is theirs, but not which of its names are files.
    expect(await links()).toEqual([]);

    await grant([mainId, treeId]);
    expect(new Set(await statuses(treeId))).toEqual(new Set([200]));
    expect(await links()).toEqual([
      { text: "secret.txt", filePath: "secret.txt" },
    ]);
  });

  it("names in Source Control only the worktrees the user may open", async () => {
    const main = await createRepository(join(outside, "team"));
    const shared = await addWorktree(main, join(outside, "team-a"), "a");
    const secret = await addWorktree(main, join(outside, "team-b"), "secret");
    const mainId = toUrlProjectId(main);
    const sharedId = toUrlProjectId(shared);
    const secretId = toUrlProjectId(secret);
    await claudeSession("11111111-1111-4111-8111-111111111111", main);
    await refreshProjects();
    const grant = async (viewProjects: string[]) =>
      limitedUsersService.update("archer", { viewProjects });
    const read = async (projectId: string) => {
      const response = await get(`/api/projects/${projectId}/git`);
      const text = await response.text();
      expect(response.status, text).toBe(200);
      expect(text).not.toContain(secret);
      expect(text).not.toContain(secretId);
      const { worktrees } = JSON.parse(text) as GitStatusInfo;
      return worktrees?.map(({ projectId: id }) => id);
    };

    // One tree of theirs is nothing to switch between.
    await grant([mainId]);
    expect(await read(mainId)).toBeUndefined();
    await grant([sharedId]);
    expect(await read(sharedId)).toBeUndefined();
    await grant([mainId, sharedId]);
    // The same shared read answers both, from either tree.
    expect(await read(mainId)).toEqual([mainId, sharedId]);
    expect(await read(sharedId)).toEqual([mainId, sharedId]);
    expect((await get(`/api/projects/${secretId}/git`)).status).toBe(404);
    for (const operation of ["check-remote", "pull", "push"]) {
      const response = await instance.app.request(
        `/api/projects/${sharedId}/git/${operation}`,
        {
          method: "POST",
          headers: { Cookie: cookie, "X-Yep-Anywhere": "true" },
        },
      );
      expect(response.status, operation).toBe(403);
    }
  });

  it("keeps a hidden worktree hidden while its main project is not", async () => {
    const main = await createRepository(join(outside, "team"));
    const tree = await addWorktree(main, join(outside, "team-fix"), "fix");
    const other = await addWorktree(main, join(outside, "team-old"), "old");
    const treeId = toUrlProjectId(tree);
    await claudeSession("11111111-1111-4111-8111-111111111111", main);
    await claudeSession("22222222-2222-4222-8222-222222222222", tree);
    // More access to the worktree than to its project keeps it a project.
    await limitedUsersService.update("archer", { viewProjects: [treeId] });
    await refreshProjects();
    const listed = async () =>
      new Set((await instance.scanner.listProjects()).map(({ path }) => path));
    expect(await listed()).toEqual(new Set([main, tree]));

    cookie = `${SESSION_COOKIE_NAME}=${await superuserSession()}`;
    const trees = async () => {
      const response = await get(
        `/api/projects/${toUrlProjectId(main)}/git?fresh=1`,
      );
      expect(response.status).toBe(200);
      const { worktrees } = (await response.json()) as GitStatusInfo;
      return worktrees?.map(({ path }) => path);
    };
    expect(await trees()).toEqual([main, tree, other]);

    await projectMetadataService.hideProject(treeId, tree);
    expect(await listed()).toEqual(new Set([main]));
    expect(await trees()).toEqual([main, other]);
    expect((await get(`/api/projects/${treeId}/git`)).status).toBe(404);
    const file = await get(`/api/projects/${treeId}/files?path=README.md`);
    expect(file.status).toBe(404);

    // Nor by a path into it, which its listed main project does not vouch for.
    const at = (kind: string, path: string) =>
      get(`/api/${kind}?path=${encodeURIComponent(path)}`);
    const ownerOf = (path: string) =>
      at(`projects/${toUrlProjectId(main)}/file-owner`, path);
    for (const folder of [tree, join(outside, "way-in")]) {
      if (folder !== tree) await symlink(tree, folder);
      const text = join(folder, "packages/app/a.txt");
      const shot = join(folder, "shot.png");
      await writeFile(shot, "not shown");
      expect((await at("local-file", text)).status).toBe(403);
      expect((await at("local-image", shot)).status).toBe(403);
      expect((await ownerOf(text)).status).toBe(403);
    }
    const beside = join(other, "packages/app/a.txt");
    expect((await at("local-file", beside)).status).toBe(200);
    expect(await (await ownerOf(beside)).json()).toMatchObject({
      owner: { projectId: toUrlProjectId(other) },
    });
  });

  it("shows a worktree session's images only as far as its folder is granted", async () => {
    const main = await createRepository(join(outside, "team"));
    const worktree = await addWorktree(main, join(outside, "team-fix"), "fix");
    const [mainId, treeId] = [toUrlProjectId(main), toUrlProjectId(worktree)];
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    await writeFile(join(worktree, "shot.png"), Buffer.from(png, "base64"));
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const agentId = "a1b2c3";
    const row = (type: string, uuid: string, content: unknown, more = {}) =>
      `${JSON.stringify({
        type,
        uuid,
        parentUuid: null,
        sessionId,
        cwd: worktree,
        timestamp: "2026-11-01T00:00:00.000Z",
        message: { role: type, content },
        ...more,
      })}\n`;
    const dir = join(testDir, "claude", claudeCwdProjectDirectory(worktree));
    await mkdir(join(dir, sessionId, "subagents"), { recursive: true });
    await writeFile(
      join(dir, `${sessionId}.jsonl`),
      [
        row("assistant", "calls", [
          {
            type: "tool_use",
            id: "by-path",
            name: "view_image",
            input: { path: "shot.png" },
          },
          { type: "tool_use", id: "inline", name: "Screenshot", input: {} },
        ]),
        row(
          "user",
          "results",
          [
            { type: "tool_result", tool_use_id: "by-path", content: "ok" },
            {
              type: "tool_result",
              tool_use_id: "inline",
              content: [
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: png,
                  },
                },
              ],
            },
          ],
          { parentUuid: "calls" },
        ),
      ].join(""),
    );
    await writeFile(
      join(dir, sessionId, "subagents", `agent-${agentId}.jsonl`),
      row("user", "delegated", "Read shot.png", {
        agentId,
        isSidechain: true,
      }),
    );
    await refreshProjects();
    const session = `/api/projects/${mainId}/sessions/${sessionId}`;
    const media = async () => {
      const response = await get(session);
      const { messages } = (await response.json()) as {
        messages: Array<{ toolResultMedia?: ToolResultMedia[] }>;
      };
      const all = messages.flatMap((message) => message.toolResultMedia ?? []);
      return ["by-path", "inline"].map(
        (call) => all.find(({ toolCallId }) => toolCallId === call)!,
      );
    };
    const agentLinks = async () => {
      const response = await get(`${session}/agents/${agentId}`);
      expect(response.status).toBe(200);
      const { messages } = (await response.json()) as {
        messages: Array<{ _projectPathLinks?: unknown[] }>;
      };
      return messages.flatMap((message) => message._projectPathLinks ?? []);
    };
    const image = async (shown: ToolResultMedia) =>
      (await get(`${session}/media/${(shown as { id?: string }).id}`)).status;

    // Someone who may read the folder has opened the session already.
    await limitedUsersService.update("archer", {
      viewProjects: [mainId, treeId],
    });
    const [shot, inline] = await media();
    expect(shot).toMatchObject({ state: "stored", mimeType: "image/png" });
    expect(await image(shot!)).toBe(200);
    expect(await agentLinks()).toEqual([
      { text: "shot.png", filePath: "shot.png" },
    ]);

    await limitedUsersService.update("archer", { viewProjects: [mainId] });
    expect(await media()).toEqual([
      {
        state: "rejected",
        toolCallId: "by-path",
        reason: "source-unavailable",
        fileBacked: true,
        filename: "shot.png",
      },
      inline,
    ]);
    expect(await image(shot!)).toBe(404);
    // What the transcript itself holds is part of the conversation.
    expect(await image(inline!)).toBe(200);
    expect(await agentLinks()).toEqual([]);
  });

  it("starts nothing in a worktree the user may only see through its project", async () => {
    const main = await createRepository(join(outside, "team"));
    const worktree = await addWorktree(main, join(outside, "team-fix"), "fix");
    const mainId = toUrlProjectId(main);
    const sessionId = "11111111-1111-4111-8111-111111111111";
    // Recent, or it would be refused for its age before its folder.
    await claudeSession(sessionId, worktree, new Date().toISOString());
    await refreshProjects();
    await limitedUsersService.update("archer", {
      newSessionProjects: [mainId],
      joinProjects: [mainId],
    });
    const refusesEverySuccessor = async () => {
      for (const action of ["resume", "reactivate", "fork", "clone"]) {
        const refused = await instance.app.request(
          `/api/projects/${mainId}/sessions/${sessionId}/${action}`,
          {
            method: "POST",
            headers: {
              Cookie: cookie,
              "X-Yep-Anywhere": "true",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ message: "go on" }),
          },
        );
        expect(refused.status, action).toBe(403);
        expect(await refused.json(), action).toEqual({
          error:
            "This session runs in a project where this user cannot start sessions",
        });
      }
    };
    await refusesEverySuccessor();
    // The same for one YA started there: what is saved with it grants nothing.
    await seedSavedMetadata(sessionMetadataService, sessionId, {
      workingProjectId: mainId,
      transcriptProjectId: toUrlProjectId(worktree),
      worktreePath: worktree,
    });
    await refusesEverySuccessor();
  });

  it("leaves no link behind when adding a worktree is refused", async () => {
    const main = await createRepository(join(root, "game"));
    const worktree = await addWorktree(main, join(root, "game-fix"), "fix");
    const mainId = toUrlProjectId(main);
    const getOrCreate = instance.scanner.getOrCreateProject.bind(
      instance.scanner,
    );
    vi.spyOn(instance.scanner, "getOrCreateProject").mockImplementationOnce(
      async (id) => {
        const project = await getOrCreate(id);
        await projectMetadataService.addProject(mainId, main);
        return project;
      },
    );
    expect((await addProject(worktree)).status).toBe(403);
    expect(sessionMetadataService.worktreeLinks.list()).toEqual([]);
    expect(projectMetadataService.getMetadata(mainId)?.ownerUsername).toBe(
      undefined,
    );
  });

  it.each(["taken by the superuser", "taken by another user", "hidden"])(
    "refuses a worktree whose project is %s while access is decided",
    async (change) => {
      const main = await createRepository(join(root, "game"));
      const worktree = await addWorktree(main, join(root, "game-fix"), "fix");
      const mainId = toUrlProjectId(main);
      const links = sessionMetadataService.worktreeLinks;
      const record = links.record.bind(links);
      let theirs: unknown;
      vi.spyOn(links, "record").mockImplementationOnce(
        (from, to, mayFold, accept) =>
          record(
            from,
            to,
            async (...question) => {
              const allowed = await mayFold(...question);
              if (change === "hidden")
                await projectMetadataService.hideProject(mainId, main);
              else
                await projectMetadataService.addProject(
                  mainId,
                  main,
                  change === "taken by another user" ? "bowyer" : undefined,
                );
              theirs = projectMetadataService.getMetadata(mainId);
              return allowed;
            },
            accept,
          ),
      );
      expect((await addProject(worktree)).status).toBe(403);
      expect(links.list()).toEqual([]);
      expect(projectMetadataService.getMetadata(mainId)).toBe(theirs);
      expect(projectMetadataService.isHiddenProjectPath(main)).toBe(
        change === "hidden",
      );
      expect(
        limitedUsersService.getActiveGrants("archer")?.newSessionProjects ?? [],
      ).not.toContain(mainId);
    },
  );

  it("adds a worktree as itself when its project is outside the directory or taken", async () => {
    const elsewhere = await createRepository(join(outside, "secret"));
    const fromOutside = await addWorktree(
      elsewhere,
      join(root, "secret-fix"),
      "fix",
    );
    const taken = await createRepository(join(root, "shared"));
    await projectMetadataService.addProject(toUrlProjectId(taken), taken);
    const ofTaken = await addWorktree(taken, join(root, "shared-fix"), "fix");
    for (const worktree of [fromOutside, ofTaken]) {
      const response = await addProject(worktree);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({
        project: { path: worktree },
      });
    }
    await claudeSession("11111111-1111-4111-8111-111111111111", elsewhere);
    await claudeSession("22222222-2222-4222-8222-222222222222", fromOutside);
    await refreshProjects();
    // Theirs stays in reach, and the project it came from stays out of it.
    expect(await listedPaths()).toEqual(new Set([fromOutside, ofTaken]));
    const visible = await get("/api/sessions");
    expect(await visible.json()).toMatchObject({
      sessions: [{ id: "22222222-2222-4222-8222-222222222222" }],
    });
    expect(
      (await get(`/api/projects/${toUrlProjectId(elsewhere)}/sessions`)).status,
    ).toBe(404);
  });

  it("keeps a worktree outside the directory of the user who owns its project", async () => {
    const main = await createRepository(join(root, "game"));
    expect((await addProject(main)).status).toBe(200);
    const worktree = await addWorktree(main, join(outside, "game-fix"), "fix");
    const sessionId = "11111111-1111-4111-8111-111111111111";
    await claudeSession(sessionId, worktree);
    await refreshProjects();
    expect(
      new Set((await instance.scanner.listProjects()).map(({ path }) => path)),
    ).toEqual(new Set([main, worktree]));
    expect(await listedPaths()).toEqual(new Set([main]));
    expect(
      (await get(`/api/projects/${toUrlProjectId(main)}/sessions/${sessionId}`))
        .ok,
    ).toBe(false);
  });
});
