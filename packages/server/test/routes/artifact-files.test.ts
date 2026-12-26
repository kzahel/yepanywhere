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
import type { ArtifactFilesResponse } from "@yep-anywhere/shared";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArtifactServer } from "../../src/artifacts/ArtifactServer.js";
import { createArtifactFilesRoutes } from "../../src/routes/artifact-files.js";
import { createLocalResourcePathPolicy } from "../../src/routes/local-resource-policy.js";
import { stalledDiscovery } from "../support/stalled-discovery.js";
import { projectForPath } from "./route-fixtures.js";

let scratch: string;
let project: string;
let server: ArtifactServer;
let policy: ReturnType<typeof createLocalResourcePathPolicy>;
let routes: ReturnType<typeof createArtifactFilesRoutes>;

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "ya-artifact-files-")));
  project = join(scratch, "project");
  await mkdir(project);
  policy = createLocalResourcePathPolicy({
    allowedPaths: [project, join(scratch, "loose")],
  });
  server = new ArtifactServer(
    { port: 4402, localOrigin: "http://artifacts.localhost:4402" },
    policy,
  );
  routes = createArtifactFilesRoutes({
    server,
    scanner: {
      listProjects: vi
        .fn()
        .mockResolvedValue([{ id: toUrlProjectId(project), path: project }]),
      readRetainedProjects: async () => ({
        projects: [],
        complete: false,
        refreshing: true,
      }),
    },
    policy,
  });
});
afterEach(async () => {
  await server.close();
  await rm(scratch, { recursive: true });
});

async function write(path: string, content = "x"): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return path;
}

async function filesOf(page: string): Promise<ArtifactFilesResponse["files"]> {
  const grant = await server.createGrant(page, "local");
  const response = await routes.request(
    `/artifacts/files?url=${encodeURIComponent(`${grant.url}#section`)}`,
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as ArtifactFilesResponse).files;
}

it("names a built page and the same-named source above its build folder", async () => {
  const page = await write(join(project, "talk/_build/talk.html"));
  const source = await write(join(project, "talk/talk.md"));
  await write(join(project, "talk/notes.md"));

  const owner = {
    projectId: toUrlProjectId(project),
    projectPath: project,
  };
  expect(await filesOf(page)).toEqual([
    {
      role: "page",
      path: page,
      owner: { ...owner, relativePath: "talk/_build/talk.html" },
    },
    {
      role: "source",
      path: source,
      owner: { ...owner, relativePath: "talk/talk.md" },
    },
  ]);
});

it("does not take a same-named file above an ordinary folder for a source", async () => {
  const page = await write(join(project, "reports/index.html"));
  await write(join(project, "index.md"));
  expect(await filesOf(page)).toHaveLength(1);
});

it("lists declared sources before guessed ones, once each", async () => {
  const chapter = await write(join(project, "text/chapter.md"));
  const script = await write(join(project, "make_report.py"));
  const guess = await write(join(project, "web/report.md"));
  const target = (id: string, source: string) =>
    `<!-- ya-source-target:v1 ${JSON.stringify({
      id,
      source,
      sourceRange: [
        [0, 0],
        [1, 0],
      ],
    })} -->`;
  const page = await write(
    join(project, "web/report.html"),
    `${target("a", "../../text/chapter.md")}${target("b", "../../text/chapter.md")}
     <!-- ya-source-target:v1 {broken} -->
     <!-- ya-artifact:v1 ${JSON.stringify({
       regenerate: {
         hook: "report",
         registrationVersion: 1,
         proposedRegistration: {
           cwd: project,
           argv: ["python3", "make_report.py", "--out", "web/report.html"],
         },
       },
     })} -->
     <!-- # sourceMappingURL=maps/report.map -->`,
  );
  expect(
    (await filesOf(page))
      .filter((file) => file.role === "source")
      .map((file) => file.path),
  ).toEqual([chapter, script, guess]);
});

it("never names a declared path the file-access policy refuses", async () => {
  await write(join(scratch, "secret/key.md"));
  await write(join(project, ".env"));
  await symlink(join(scratch, "secret/key.md"), join(project, "report.md"));
  const named = [join(scratch, "secret/key.md"), ".env", "missing.md"];
  const page = await write(
    join(project, "report.html"),
    named
      .map(
        (source, index) =>
          `<!-- ya-source-target:v1 ${JSON.stringify({ id: `${index}`, source })} -->`,
      )
      .join(""),
  );
  expect((await filesOf(page)).map((file) => file.path)).toEqual([page]);
});

it("names known owners while project discovery is stalled", async () => {
  const scanner = stalledDiscovery([projectForPath(project)]);
  routes = createArtifactFilesRoutes({ server, scanner, policy });
  const page = await write(join(project, "report.html"));
  await write(join(project, "report.md"));
  expect((await filesOf(page)).map((file) => file.owner?.relativePath)).toEqual(
    ["report.html", "report.md"],
  );
  expect(scanner.listProjects).not.toHaveBeenCalled();
});

it("reports no owner for a page outside every project", async () => {
  const page = await write(join(scratch, "loose/page.html"));
  expect(await filesOf(page)).toEqual([
    { role: "page", path: page, owner: null },
  ]);
});

it("refuses links that are not live artifact grants", async () => {
  const status = async (url: string) =>
    (await routes.request(`/artifacts/files?url=${encodeURIComponent(url)}`))
      .status;
  expect(await status("not a url")).toBe(400);
  expect(await status("http://elsewhere.test/a/token/page.html")).toBe(403);
  expect(
    await status("http://artifacts.localhost:4402/a/token/page.html"),
  ).toBe(404);
});
