import {
  mkdir,
  mkdtemp,
  open,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpBindings } from "@hono/node-server";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createLocalResourcePathPolicy } from "../../src/routes/local-resource-policy.js";
import { mountPublicShareRoutes } from "../../src/routes/public-share-mounting.js";
import { PublicShareService } from "../../src/services/PublicShareService.js";
import type { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { stalledDiscovery } from "../support/stalled-discovery.js";
import { projectForPath } from "./route-fixtures.js";

// Shares read projects through Linux descriptors and fail closed elsewhere.
// This test is about which project list admits a link, on every host.
vi.mock("../../src/utils/projectFileAccess.js", async (original) => ({
  ...(await original<typeof import("../../src/utils/projectFileAccess.js")>()),
  openProjectRelativeFile: async (projectRoot: string, path: string) => {
    const filePath = join(projectRoot, path);
    await beforeOpen?.();
    const handle = await open(filePath, "r").catch(() => null);
    return handle && { filePath, handle, stats: await handle.stat() };
  },
}));

let root: string;
let beforeOpen: (() => Promise<void>) | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-share-evidence-")));
});
afterEach(async () => {
  beforeOpen = undefined;
  await rm(root, { recursive: true, force: true });
});

it.each([
  { confirmed: true, repointed: false, status: 200 },
  { confirmed: false, repointed: false, status: 404 },
  // The name is taken by another file between the check and the read.
  { confirmed: true, repointed: true, status: 404 },
])(
  "a live file share waits for discovery before following a link into another project (confirmed: $confirmed, repointed: $repointed)",
  async ({ confirmed, repointed, status }) => {
    const project = join(root, "project");
    const other = join(root, "other");
    const linked = join(other, "linked.md");
    await mkdir(project);
    await mkdir(other);
    await writeFile(linked, "linked\n");
    await writeFile(join(project, "page.md"), "[Linked](../other/linked.md)\n");
    const publicShareService = new PublicShareService({
      dataDir: join(root, "data"),
    });
    await publicShareService.initialize();
    const { secret } = await publicShareService.createFileShare({
      projectId: toUrlProjectId(project),
      path: "page.md",
      title: "Page",
      buildPublicUrl: (value) => `https://ya.example/share/${value}/file`,
    });

    // The saved list still names the linked project after a restart.
    const scanner = stalledDiscovery([projectForPath(other)]);
    const app = new Hono<{ Bindings: HttpBindings }>();
    mountPublicShareRoutes(
      app,
      {
        publicShareService,
        serverSettingsService: {
          getSetting: (name: string) => name === "publicSharesEnabled",
        } as unknown as ServerSettingsService,
      },
      {
        supervisor: { getProcessForSession: () => undefined },
        scanner: scanner as unknown as ProjectScanner,
        projectDisplayName: () => "Project",
        effectiveDataDir: join(root, "data"),
        localResourcePathPolicy: createLocalResourcePathPolicy({
          allowedPaths: [],
          scanner,
        }),
      },
    );
    const response = Promise.resolve(
      app.request(
        `/public-api/shares/${secret}/files/raw?path=${encodeURIComponent(linked)}`,
      ),
    );
    expect(await scanner.outcome(response)).toBe("waits");
    if (repointed)
      beforeOpen = async () => {
        await writeFile(join(root, "secret.md"), "secret\n");
        await rename(join(root, "secret.md"), linked);
      };
    // A failed refresh keeps the project listed without confirming it.
    scanner.settle(
      [projectForPath(other)],
      confirmed ? [projectForPath(other)] : [],
    );
    expect((await response).status).toBe(status);
    expect(scanner.readRetainedProjects).not.toHaveBeenCalled();
  },
);
