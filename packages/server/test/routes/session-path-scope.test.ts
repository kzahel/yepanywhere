import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PRINCIPAL_VARIABLE,
  type Principal,
} from "../../src/auth/principal.js";
import { encodeProjectId } from "../../src/projects/paths.js";
import { createLocalFileRoutes } from "../../src/routes/local-file.js";
import { createLocalImageRoutes } from "../../src/routes/local-image.js";
import { createSessionPathScopeResolver } from "../../src/routes/session-path-scope.js";

const limitedTo = (...projectPaths: string[]): Principal => ({
  kind: "limited",
  username: "archer",
  grants: {
    newSessionProjects: [],
    joinProjects: [],
    viewProjects: projectPaths.map(encodeProjectId),
    joinStaleOffsetMinutes: 0,
    lock: {},
  },
  switched: false,
  locked: true,
  via: "direct",
});

describe("session-scoped local files", () => {
  const roots: string[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true })),
    );
  });

  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "ya-session-path-scope-"));
    roots.push(root);
    const projectPath = join(root, "project");
    const stateRoot = join(root, "session-sandboxes");
    const tempDir = join(stateRoot, "project-abc", "tmp");
    const outside = join(root, "outside");
    await Promise.all([
      mkdir(projectPath, { recursive: true }),
      mkdir(tempDir, { recursive: true }),
      mkdir(outside, { recursive: true }),
    ]);
    await writeFile(join(tempDir, "note.txt"), "sandbox tmp\n");
    await writeFile(join(tempDir, "shot.png"), "png");
    await writeFile(join(projectPath, "readme.txt"), "project\n");
    await writeFile(join(outside, "secret.txt"), "host\n");
    const metadata = {
      sandboxed: {
        sandboxLevel: "project-write",
        sandboxStateKey: "project-abc",
        sandboxProjectPath: projectPath,
      },
      plain: { sandboxProjectPath: projectPath },
    } as Record<string, Record<string, string>>;
    const scope = createSessionPathScopeResolver({
      sessionMetadataService: {
        getMetadata: (id: string) => metadata[id] as never,
      },
      sandboxStateRoot: stateRoot,
      // The superuser's host-wide allow-set; the limited user never gets it.
      allowedPaths: () => [outside, projectPath],
      includeProjects: () => false,
    });
    const limited = limitedTo(projectPath);
    return { root, projectPath, outside, scope, limited };
  }

  function app(
    scope: ReturnType<typeof createSessionPathScopeResolver>,
    principal: Principal | undefined,
  ) {
    const deps = { allowedPaths: [] as string[], scope };
    const app = new Hono();
    app.use("*", async (c, next) => {
      if (principal) c.set(PRINCIPAL_VARIABLE as never, principal as never);
      await next();
    });
    app.route(
      "/api/sessions/:sessionId/local-file",
      createLocalFileRoutes(deps),
    );
    app.route(
      "/api/sessions/:sessionId/local-image",
      createLocalImageRoutes(deps),
    );
    return app;
  }

  it("reads a sandboxed session's /tmp from its private directory", async () => {
    const { scope, limited } = await fixture();
    for (const principal of [undefined, limited]) {
      const response = await app(scope, principal).request(
        "/api/sessions/sandboxed/local-file?path=/tmp/note.txt",
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("sandbox tmp\n");
      const image = await app(scope, principal).request(
        "/api/sessions/sandboxed/local-image?path=/tmp/shot.png",
      );
      expect(image.status).toBe(200);
    }
  });

  it("confines a limited user to the session's project and sandbox temp", async () => {
    const { scope, outside, projectPath, limited } = await fixture();
    const asLimited = app(scope, limited);
    // The sandbox binds its project at the project's own path, so a project
    // file stays the project's even though this fixture lives under /tmp.
    expect(
      (
        await asLimited.request(
          `/api/sessions/sandboxed/local-file?path=${join(projectPath, "readme.txt")}`,
        )
      ).status,
    ).toBe(200);
    // Outside the project, with no /tmp rerouting in the way, is refused.
    expect(
      (
        await asLimited.request(
          `/api/sessions/plain/local-file?path=${join(outside, "secret.txt")}`,
        )
      ).status,
    ).toBe(403);
    // The superuser keeps the host-wide allow-set through the same door.
    const host = await app(scope, undefined).request(
      `/api/sessions/plain/local-file?path=${join(outside, "secret.txt")}`,
    );
    expect(host.status).toBe(200);
    expect(await host.text()).toBe("host\n");
    // In the sandboxed session that /tmp path is the sandbox's, never the
    // host file behind it.
    const sandboxed = await app(scope, undefined).request(
      `/api/sessions/sandboxed/local-file?path=${join(outside, "secret.txt")}`,
    );
    expect(sandboxed.status).not.toBe(200);
  });

  it("looks up no file named in a limited user's local-file preview", async () => {
    const { scope, outside, projectPath, limited } = await fixture();
    const doc = join(projectPath, "doc.md");
    await writeFile(doc, "![a](../outside/photo) ![b](plot) ![c](leak)\n");
    await writeFile(join(outside, "photo.png"), "png");
    await writeFile(join(projectPath, "plot.png"), "png");
    await symlink(join(outside, "photo.png"), join(projectPath, "leak.png"));
    const preview = async (principal: Principal | undefined) => {
      const response = await app(scope, principal).request(
        `/api/sessions/plain/local-file?render=1&path=${encodeURIComponent(doc)}`,
      );
      expect(response.status).toBe(200);
      return response.text();
    };
    const full = await preview(undefined);
    expect(full).toContain("photo.png");
    expect(full).toContain("plot.png");
    expect(full).toContain("leak.png");
    const confined = await preview(limited);
    expect(confined).not.toContain("photo.png");
    // It has no project index to tell a project file from a link out of it.
    expect(confined).not.toContain("plot.png");
    expect(confined).not.toContain("leak.png");
  });

  it("leaves an unsandboxed session's paths as they are", async () => {
    const { scope } = await fixture();
    const response = await app(scope, undefined).request(
      "/api/sessions/plain/local-file?path=/tmp/note.txt",
    );
    expect(response.status).not.toBe(200);
  });

  it("keeps home-relative reads inside the limited user's session scope", async () => {
    const { root, scope, limited } = await fixture();
    vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", root);
    const door = "/api/sessions/plain/local-file?path=";
    const asLimited = app(scope, limited);
    const project = await asLimited.request(`${door}~/project/readme.txt`);
    expect(project.status).toBe(200);
    expect(await project.text()).toBe("project\n");
    const outside = `${door}~/outside/secret.txt`;
    expect((await asLimited.request(outside)).status).toBe(403);
    const asOwner = await app(scope, undefined).request(outside);
    expect(asOwner.status).toBe(200);
    expect(await asOwner.text()).toBe("host\n");
  });

  it("refuses a limited user a session with no project", async () => {
    const { scope, limited } = await fixture();
    const response = await app(scope, limited).request(
      "/api/sessions/unknown/local-file?path=/tmp/note.txt",
    );
    expect(response.status).toBe(404);
  });

  it("gives access to a worktree only by a grant of its own folder", async () => {
    const { root, projectPath } = await fixture();
    const worktree = join(root, "worktree");
    const stateRoot = join(root, "session-sandboxes");
    await mkdir(worktree);
    await writeFile(join(worktree, "private.txt"), "worktree\n");
    const mainId = encodeProjectId(projectPath);
    const worktreeId = encodeProjectId(worktree);
    const metadata: Record<string, object> = {
      // Moved back to the worktree it runs in, and one sandboxed there.
      plain: { workingProjectId: worktreeId },
      sandboxed: {
        workingProjectId: mainId,
        sandboxLevel: "project-write",
        sandboxStateKey: "project-abc",
        sandboxProjectPath: worktree,
      },
    };
    const scope = createSessionPathScopeResolver({
      sessionMetadataService: {
        getMetadata: (id: string) => metadata[id] as never,
        worktreeLinks: {
          owningProjectId: (id) => (id === worktreeId ? mainId : id),
        },
      },
      sandboxStateRoot: stateRoot,
      allowedPaths: () => [root],
      includeProjects: () => false,
    });
    const read = async (principal: Principal, id: string, path: string) =>
      (
        await app(scope, principal).request(
          `/api/sessions/${id}/local-file?path=${path}`,
        )
      ).status;
    const secret = join(worktree, "private.txt");
    for (const id of ["plain", "sandboxed"]) {
      expect(await read(limitedTo(projectPath), id, secret)).toBe(403);
      expect(await read(limitedTo(projectPath, worktree), id, secret)).toBe(
        200,
      );
    }
    // What the grant does cover, and the session's own scratch space, stay.
    expect(
      await read(
        limitedTo(projectPath),
        "plain",
        join(projectPath, "readme.txt"),
      ),
    ).toBe(200);
    expect(
      await read(limitedTo(projectPath), "sandboxed", "/tmp/note.txt"),
    ).toBe(200);
  });
});
