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
import { type FileContentResponse, toUrlProjectId } from "@yep-anywhere/shared";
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
      ]) {
        const refused = await get(LIMITED, route, path);
        expect(refused.status, path).toBe(403);
        expect(await refused.json()).toEqual({ error: "Superuser required" });
      }
      expect(
        (await get(LIMITED, route, outsideFile, "&metadata=only")).status,
      ).toBe(403);
      expect((await get(LIMITED, route, "escape/secret.txt")).status).toBe(400);
      expect((await get(LIMITED, route, "notes.md")).status).toBe(200);
    },
  );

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

  it("does not tell a limited user which host paths in a file exist", async () => {
    const preview = async (principal: Principal) => {
      const response = await get(
        principal,
        "files",
        "notes.md",
        "&highlight=true",
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as FileContentResponse;
      return [body.highlightedHtml, body.renderedMarkdownHtml];
    };

    // Discovery follows the response, so the superuser's links come on a
    // later read; by then the policy knows the file exists.
    await vi.waitFor(async () => {
      for (const html of await preview(SUPERUSER)) {
        expect(html).toContain("<a ");
      }
    });
    for (const html of await preview(LIMITED)) {
      expect(html).toContain("secret.txt");
      expect(html).not.toContain("<a ");
    }
  });
});
