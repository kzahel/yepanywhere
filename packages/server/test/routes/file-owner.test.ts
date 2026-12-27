import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type FileOwnerResponse, toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PRINCIPAL_VARIABLE,
  type Principal,
} from "../../src/auth/principal.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import {
  createFileOwnerRoutes,
  findKnownFileOwners,
} from "../../src/routes/file-owner.js";
import type { Project } from "../../src/supervisor/types.js";
import {
  addWorktree,
  createRepository,
} from "../utils/git-worktree-fixture.js";
import { stalledDiscovery } from "../support/stalled-discovery.js";

describe("file-owner route", () => {
  let base: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "yep-file-owner-")));
    await mkdir(join(base, "c"), { recursive: true });
    await symlink(join(base, "c"), join(base, "link"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  });

  async function file(path: string): Promise<string> {
    const absolute = join(base, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, "x\n");
    return absolute;
  }

  /** `a` is the conversation's project; `link` is a symlink to `c`. */
  async function createApp(
    principal?: Principal,
    scanner?: Pick<ProjectScanner, "listProjects" | "readRetainedProjects">,
  ) {
    const projects = ["a", "b", "b/nested", "link"].map((name) => {
      const path = join(base, name);
      return { id: toUrlProjectId(path), path } as Project;
    });
    const current = projects[0]!;
    const routes = createFileOwnerRoutes({
      scanner: {
        async getProject(id: string) {
          return projects.find((project) => project.id === id) ?? null;
        },
        listProjects: scanner?.listProjects ?? (async () => projects),
        readRetainedProjects:
          scanner?.readRetainedProjects ??
          (async () => ({ projects, complete: true, refreshing: false })),
      } as unknown as ProjectScanner,
      allowedPaths: () => [join(base, "outside")],
      includeProjects: () => true,
    });
    const app = new Hono();
    if (principal) {
      app.use("*", async (c, next) => {
        c.set(PRINCIPAL_VARIABLE as never, principal as never);
        await next();
      });
    }
    app.route("/", routes);
    return async (path: string) => {
      const response = await app.request(
        `/${current.id}/file-owner?path=${encodeURIComponent(path)}`,
      );
      return {
        status: response.status,
        body: (await response.json()) as FileOwnerResponse,
      };
    };
  }

  it("names the project that owns a file linked from another project", async () => {
    const lookup = await createApp();
    const path = await file("b/gaps/example.md");
    expect(await lookup(path)).toEqual({
      status: 200,
      body: {
        owner: {
          projectId: toUrlProjectId(join(base, "b")),
          projectPath: join(base, "b"),
          relativePath: "gaps/example.md",
        },
      },
    });
  });

  it("gives a nested project its own files", async () => {
    const lookup = await createApp();
    const path = await file("b/nested/gaps/example.md");
    const { body } = await lookup(path);
    expect(body.owner?.projectPath).toBe(join(base, "b/nested"));
    expect(body.owner?.relativePath).toBe("gaps/example.md");
  });

  it("matches a symlinked project root through either spelling", async () => {
    const lookup = await createApp();
    const resolved = await file("c/docs/notes.md");
    const expected = {
      projectId: toUrlProjectId(join(base, "link")),
      projectPath: join(base, "link"),
      relativePath: "docs/notes.md",
    };
    expect((await lookup(resolved)).body.owner).toEqual(expected);
    expect((await lookup(join(base, "link/docs/notes.md"))).body.owner).toEqual(
      expected,
    );
  });

  it("expands ~/ against the server's home", async () => {
    const lookup = await createApp();
    await file("b/build/review.pdf");
    vi.stubEnv("HOME", base);
    const { body } = await lookup("~/b/build/review.pdf");
    expect(body.owner?.projectPath).toBe(join(base, "b"));
    expect(body.owner?.relativePath).toBe("build/review.pdf");
  });

  it("reports an allowed file outside every project as unowned", async () => {
    const lookup = await createApp();
    const path = await file("outside/report.md");
    expect(await lookup(path)).toEqual({ status: 200, body: { owner: null } });
  });

  const known = (name: string) => {
    const path = join(base, name);
    return { id: toUrlProjectId(path), path } as Project;
  };

  it("answers from known projects while discovery is stalled", async () => {
    const partial = stalledDiscovery([known("b")]);
    const owned = await (await createApp(undefined, partial))(
      await file("b/notes.md"),
    );
    expect(owned.body.owner?.projectPath).toBe(join(base, "b"));

    // A complete list has nothing more to wait for.
    const complete = stalledDiscovery([known("b")], { complete: true });
    const unowned = await (await createApp(undefined, complete))(
      await file("outside/report.md"),
    );
    expect(unowned).toEqual({ status: 200, body: { owner: null } });
    expect(partial.listProjects).not.toHaveBeenCalled();
    expect(complete.listProjects).not.toHaveBeenCalled();
  });

  it("waits for discovery to name the owner an incomplete list lacks", async () => {
    const scanner = stalledDiscovery([known("a")]);
    const lookup = await createApp(undefined, scanner);
    const answer = lookup(await file("outside/new/notes.md"));
    expect(await scanner.outcome(answer)).toBe("waits");
    scanner.settle([known("a"), known("outside/new")]);
    expect((await answer).body.owner).toMatchObject({
      projectPath: join(base, "outside/new"),
      relativePath: "notes.md",
    });
  });

  it("answers a batch from one list once it has to wait", async () => {
    // `a` seems to own its nested project's file until discovery finds it.
    const scanner = stalledDiscovery([known("a")]);
    const files = ["a/nested/page.html", "c/source.md"].map((name) => {
      const path = join(base, name);
      return { written: path, resolved: path };
    });
    const owners = findKnownFileOwners(scanner, files);
    expect(await scanner.outcome(owners)).toBe("waits");
    scanner.settle([known("a"), known("a/nested"), known("c")]);
    expect((await owners).map((owner) => owner?.projectPath)).toEqual([
      join(base, "a/nested"),
      join(base, "c"),
    ]);
  });

  it("gives a worktree's file to its deepest project, in any order", async () => {
    const main = await createRepository(join(base, "repo"));
    const worktree = await addWorktree(main, join(base, "fix"), "fix");
    const path = join(worktree, "packages/app/a.txt");
    const projects = ["repo", "repo/packages/app"].map(known);
    for (const ordered of [projects, projects.toReversed()]) {
      const [found] = await findKnownFileOwners(
        {
          listProjects: async () => ordered,
          readRetainedProjects: async () => ({
            projects: ordered,
            complete: true,
            refreshing: false,
          }),
        },
        [{ written: path, resolved: path }],
      );
      expect(found).toEqual({
        projectId: toUrlProjectId(join(worktree, "packages/app")),
        projectPath: join(worktree, "packages/app"),
        relativePath: "a.txt",
      });
    }
  });

  it("names no owner in a worktree hidden as its own project", async () => {
    const main = await createRepository(join(base, "repo"));
    const tree = await addWorktree(main, join(base, "fix"), "fix");
    const other = await addWorktree(main, join(base, "other"), "other");
    const within = (folder: string) => join(folder, "packages/app/a.txt");
    const ownersWith = async (hidden: string, names: string[]) => {
      const projects = names.map(known);
      const owners = await findKnownFileOwners(
        {
          listProjects: async () => projects,
          readRetainedProjects: async () => ({
            projects,
            complete: true,
            refreshing: false,
          }),
          isHiddenProjectPath: (path) => path === hidden,
        },
        [tree, other].map((folder) => ({
          written: within(folder),
          resolved: within(folder),
        })),
      );
      return owners.map((owner) => owner?.projectPath ?? null);
    };
    const app = "packages/app";
    expect(await ownersWith(tree, ["repo"])).toEqual([null, other]);
    // The deepest folder decides, and the one around it does not stand in.
    expect(await ownersWith(join(tree, app), ["repo", `repo/${app}`])).toEqual([
      null,
      join(other, app),
    ]);
    // Folders that enclose a hidden worktree still hold its files.
    expect(await ownersWith(tree, ["repo", "."])).toEqual([base, other]);
  });

  it("refuses missing files, disallowed files, and limited users", async () => {
    const lookup = await createApp();
    expect((await lookup(join(base, "b/missing.md"))).status).toBe(404);
    const disallowed = await file("elsewhere/secret.md");
    expect((await lookup(disallowed)).status).toBe(403);
    const limited = await createApp({
      kind: "limited",
      username: "alice",
    } as unknown as Principal);
    expect((await limited(await file("b/x.md"))).status).toBe(403);
  });
});
