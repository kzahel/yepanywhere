import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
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

/** A server on the state of the one before it, as after a restart. */
function start(origins = { localOrigin: LOCAL, publicOrigin: PUBLIC }) {
  const site = join(root, "project", "site");
  return new ArtifactServer(
    {
      port: 4402,
      ...origins,
      vhostPublicRoot: "example.org",
      vhostSites: [
        { name: "page", path: page, public: true },
        { name: "site", path: site, public: true },
      ],
    },
    createLocalResourcePathPolicy({
      allowedPaths: [],
      // A test may stall discovery again.
      scanner: {
        listProjects: () => scanner.listProjects(),
        listSettledProjects: () => scanner.listSettledProjects(),
        readRetainedProjects: () => scanner.readRetainedProjects(),
      },
    }),
    { stateDir: join(root, "state") },
  );
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-artifact-evidence-")));
  const project = join(root, "project");
  await mkdir(join(project, "site", "docs"), { recursive: true });
  page = join(project, "site", "page.html");
  await writeFile(page, "<h1>Page</h1>");
  await writeFile(join(project, "site", "data.txt"), "data");
  await writeFile(join(project, "secret.txt"), "secret");
  scanner = stalledDiscovery([projectForPath(project)]);
  server = start();
});
afterEach(async () => {
  await server.close();
  await rm(root, { recursive: true });
});

const read = async (url: string, ingress: "local" | "public" = "local") => {
  const response = await server.dispatchHost(
    new Request(url),
    undefined,
    undefined,
    ingress,
  );
  return response?.status;
};

it("opens the owner's local viewer from a known project", async () => {
  const grant = await server.createGrant(page, "local");
  expect(await read(grant.url)).toBe(200);
  expect((await server.linkedSite(page)).files).toHaveLength(1);
  expect(scanner.listProjects).not.toHaveBeenCalled();
  expect(scanner.listSettledProjects).not.toHaveBeenCalled();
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

it("takes a grant for local only if it was made so, not from the Host header", async () => {
  const known = projectForPath(join(root, "project"));
  scanner.settle([known]);
  const shared = await server.createGrant(page, "public");
  const own = await server.createGrant(page, "local");
  expect(new URL(own.url).pathname).not.toBe(new URL(shared.url).pathname);
  // Neither audience is handed the other's link again.
  expect((await server.createGrant(page, "public")).url).toBe(shared.url);

  scanner = stalledDiscovery([known]);
  expect(await read(own.url)).toBe(200);
  const response = read(shared.url.replace(PUBLIC, LOCAL));
  expect(await scanner.outcome(response)).toBe("waits");
  scanner.settle([known], []);
  expect(await response).toBe(403);
});

it("takes no Host header for a local reader on the public listener", async () => {
  const grant = await server.createGrant(page, "local");
  expect(await read(grant.url, "local")).toBe(200);
  const response = read(grant.url, "public");
  expect(await scanner.outcome(response)).toBe("waits");
  scanner.settle([]);
  expect(await response).toBe(403);
});

it("makes no local link where the local origin is also the public one", async () => {
  await server.close();
  server = start({ localOrigin: PUBLIC, publicOrigin: PUBLIC });
  const granted = server.createGrant(page, "local");
  expect(await scanner.outcome(granted)).toBe("waits");
  scanner.settle([projectForPath(join(root, "project"))]);
  const { url } = await granted;
  // It is the public link, whichever was asked for.
  expect((await server.createGrant(page, "public")).url).toBe(url);
  scanner = stalledDiscovery([projectForPath(join(root, "project"))]);
  expect(await scanner.outcome(read(url))).toBe("waits");
  scanner.settle([]);
});

it("treats a grant saved without its audience as public", async () => {
  const grant = await server.createGrant(page, "local");
  await server.close();
  const file = join(root, "state", "grants.json");
  const saved = await readFile(file, "utf8");
  expect(saved).toContain('"audience":"local"');
  await writeFile(file, saved.replace('"audience":"local",', ""));
  server = start();
  await server.ready;
  const response = read(grant.url);
  expect(await scanner.outcome(response)).toBe("waits");
  scanner.settle([]);
  expect(await response).toBe(403);
});

it.skipIf(process.platform === "win32").each([
  {
    served: "an artifact",
    url: async () =>
      (await server.createGrant(page, "local")).url
        .replace(LOCAL, PUBLIC)
        .replace("page.html", "data.txt"),
  },
  {
    served: "a published folder",
    url: async () => "https://site.example.org/data.txt",
  },
])(
  "does not serve $served a file repointed outside it during the wait",
  async ({ url }) => {
    const project = join(root, "project");
    const response = read(await url());
    expect(await scanner.outcome(response)).toBe("waits");
    await rm(join(project, "site", "data.txt"));
    // Still inside the allowed project, so only containment refuses it.
    await symlink(
      join(project, "secret.txt"),
      join(project, "site", "data.txt"),
    );
    scanner.settle([projectForPath(project)]);
    expect(await response).toBe(404);
  },
);

it("does not redirect to a folder it may not serve", async () => {
  const response = read("https://site.example.org/docs");
  expect(await scanner.outcome(response)).toBe("waits");
  scanner.settle([]);
  expect(await response).toBe(403);
});
