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
  type FileContentResponse,
  type FolderListingResponse,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PRINCIPAL_VARIABLE,
  type Principal,
  SUPERUSER,
} from "../../src/auth/principal.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createFilesRoutes } from "../../src/routes/files.js";

const LIMITED = { kind: "limited", username: "guest" } as Principal;

/**
 * A project grant reads that project only, although the file-access policy
 * these routes share serves the superuser far more of the host.
 * topics/limited-users.md § Delivery v1 — Authorization.
 */
describe("host paths on the project file routes", () => {
  let root: string;
  let projectDir: string;
  let outsideFile: string;
  let get: (
    principal: Principal | undefined,
    route: string,
    path: string,
    query?: string,
  ) => Promise<Response>;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "ya-host-paths-")));
    projectDir = join(root, "project");
    const outsideDir = join(root, "outside");
    outsideFile = join(outsideDir, "secret.txt");
    await mkdir(projectDir);
    await mkdir(outsideDir);
    await writeFile(outsideFile, "secret");
    await writeFile(join(projectDir, "notes.md"), `See ${outsideFile} there\n`);
    await symlink(outsideDir, join(projectDir, "escape"), "junction");

    const projectId = toUrlProjectId(projectDir);
    // One instance for every principal, as in the app, so that what the
    // superuser's reads teach the policy is there for a limited one to leak.
    const routes = createFilesRoutes({
      scanner: {
        getProject: async (id: string) =>
          id === projectId ? { id, path: projectDir } : null,
        listProjects: async () => [{ id: projectId, path: projectDir }],
      } as unknown as ProjectScanner,
      allowedPaths: () => [outsideDir],
    });
    get = async (principal, route, path, query = "") => {
      const app = new Hono();
      app.use("*", async (c, next) => {
        if (principal) c.set(PRINCIPAL_VARIABLE as never, principal as never);
        await next();
      });
      app.route("/", routes);
      return app.request(
        `/${projectId}/${route}?path=${encodeURIComponent(path)}${query}`,
      );
    };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each(["files", "files/raw"])(
    "confines a limited user's %s reads to the project",
    async (route) => {
      for (const path of [
        outsideFile,
        join(root, "outside", "missing.txt"),
        "~/secret.txt",
        "C:\\secret.txt",
        // Even its own file: the client names those relatively.
        join(projectDir, "notes.md"),
      ]) {
        const refused = await get(LIMITED, route, path);
        expect(refused.status, path).toBe(403);
        expect(await refused.json()).toEqual({ error: "Superuser required" });
      }
      expect((await get(LIMITED, route, "escape/secret.txt")).status).toBe(400);
      expect((await get(LIMITED, route, "notes.md")).status).toBe(200);
    },
  );

  it("refuses a limited user's freshness probe of a host path", async () => {
    const probe = await get(LIMITED, "files", outsideFile, "&metadata=only");
    expect(probe.status).toBe(403);
  });

  it.each(["files", "files/raw"])(
    "serves %s host paths to the superuser and to a share's own instance",
    async (route) => {
      // A public share's attachment read runs with no principal at all.
      for (const principal of [SUPERUSER, undefined]) {
        const response = await get(principal, route, outsideFile);
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("secret");
      }
    },
  );

  it("neither looks up host paths in a limited user's file nor links known ones", async () => {
    const otherFile = join(root, "outside", "other.txt");
    await writeFile(otherFile, "other");
    await writeFile(join(projectDir, "other.md"), `See ${otherFile} there\n`);
    const preview = async (principal: Principal, path: string) => {
      const response = await get(principal, "files", path, "&highlight=true");
      expect(response.status).toBe(200);
      const body = (await response.json()) as FileContentResponse;
      return `${body.highlightedHtml}${body.renderedMarkdownHtml}`;
    };

    // A read links only host paths already looked up, then looks up the rest
    // once it has answered. So the superuser's lookup of another file, queued
    // after any the limited read made, marks when that one would be done.
    await preview(LIMITED, "notes.md");
    await vi.waitFor(async () =>
      expect(await preview(SUPERUSER, "other.md")).toContain("<a "),
    );
    expect(await preview(SUPERUSER, "notes.md")).not.toContain("<a ");

    const limited = await preview(LIMITED, "other.md");
    expect(limited).toContain("other.txt");
    expect(limited).not.toContain("<a ");
  });

  it("does not resolve an extensionless image outside a limited user's project", async () => {
    await writeFile(
      join(projectDir, "images.md"),
      `![a](../outside/pic) ![b](${join(root, "outside", "pic")})\n`,
    );
    const preview = async (principal: Principal) => {
      const response = await get(
        principal,
        "files",
        "images.md",
        "&highlight=true",
      );
      return ((await response.json()) as FileContentResponse)
        .renderedMarkdownHtml;
    };

    const before = await preview(LIMITED);
    await writeFile(join(root, "outside", "pic.png"), "png");
    // The superuser goes first, so a shared render cache would show here.
    expect(await preview(SUPERUSER)).toContain("pic.png");
    expect(await preview(LIMITED)).toBe(before);
  });

  it("tells a limited user nothing about where an escaping link leads", async () => {
    await symlink(outsideFile, join(projectDir, "linked.txt"));
    await symlink(join(root, "gone.txt"), join(projectDir, "dangling.txt"));
    const list = async (principal: Principal) => {
      const response = await get(principal, "files/list", "");
      const { entries } = (await response.json()) as FolderListingResponse;
      return Object.fromEntries(entries.map((entry) => [entry.name, entry]));
    };
    const limited = await list(LIMITED);
    for (const name of ["escape", "linked.txt", "dangling.txt"]) {
      expect(limited[name]).toEqual({ name, kind: "other" });
    }
    expect(limited["notes.md"]?.kind).toBe("file");
    expect((await list(SUPERUSER))["linked.txt"]).toMatchObject({
      kind: "file",
      size: 6,
    });

    // The same answer whether or not the outside file exists.
    for (const route of ["files", "files/raw", "files/list"]) {
      for (const path of [
        "escape/secret.txt",
        "escape/missing.txt",
        "linked.txt",
        "dangling.txt",
      ]) {
        expect((await get(LIMITED, route, path)).status, path).toBe(400);
      }
      expect((await get(LIMITED, route, "missing.txt")).status).toBe(404);
    }
  });
});
