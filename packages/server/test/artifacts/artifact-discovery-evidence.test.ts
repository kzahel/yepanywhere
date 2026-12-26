import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ArtifactServer } from "../../src/artifacts/ArtifactServer.js";
import { createLocalResourcePathPolicy } from "../../src/routes/local-resource-policy.js";
import { projectForPath } from "../routes/route-fixtures.js";
import { stalledDiscovery } from "../support/stalled-discovery.js";

const LOCAL = "http://artifacts.localhost:3400";
const PUBLIC = "https://artifacts.example.org";

let root: string;
let page: string;
let server: ArtifactServer;
let scanner: ReturnType<typeof stalledDiscovery>;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-artifact-evidence-")));
  const project = join(root, "project");
  await mkdir(project);
  page = join(project, "page.html");
  await writeFile(page, "<h1>Page</h1>");
  scanner = stalledDiscovery([projectForPath(project)]);
  server = new ArtifactServer(
    {
      port: 4402,
      localOrigin: LOCAL,
      publicOrigin: PUBLIC,
      vhostPublicRoot: "example.org",
      vhostSites: [{ name: "page", path: page, public: true }],
    },
    createLocalResourcePathPolicy({ allowedPaths: [], scanner }),
  );
});
afterEach(async () => {
  await server.close();
  await rm(root, { recursive: true });
});

const read = async (url: string) => {
  const response = await server.dispatchHost(new Request(url));
  return response?.status;
};

it("opens the owner's local viewer from a known project", async () => {
  const grant = await server.createGrant(page, "local");
  expect(await read(grant.url)).toBe(200);
  expect((await server.linkedSite(page)).files).toHaveLength(1);
  expect(scanner.listProjects).not.toHaveBeenCalled();
});

it("keeps public links waiting for settled discovery", async () => {
  const grant = await server.createGrant(page, "local");
  // The bearer works on either origin; the public one must not trust the
  // saved project.
  const response = read(grant.url.replace(LOCAL, PUBLIC));
  expect(await scanner.outcome(response)).toBe("waits");
  scanner.settle([]);
  expect(await response).toBe(403);
  await expect(server.createGrant(page, "public")).rejects.toMatchObject({
    status: 403,
  });
});

it("keeps published addresses waiting, whatever the owner's view found", async () => {
  await server.linkedSite(page);
  const response = read("https://page.example.org/");
  expect(await scanner.outcome(response)).toBe("waits");
  const published = server.allowsPath(page);
  scanner.settle([]);
  expect(await response).toBe(404);
  expect(await published).toMatchObject({ ok: false, status: 403 });
});
