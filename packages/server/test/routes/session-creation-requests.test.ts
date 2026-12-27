import { type LimitedUserGrants, toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  type Principal,
  PRINCIPAL_VARIABLE,
} from "../../src/auth/principal.js";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { createSessionCreationRequests } from "../../src/routes/session-creation-requests.js";
import { snapshotCreationLaunch } from "../../src/sessions/session-creation-launch.js";
import type { SessionLaunchOptions } from "../../src/supervisor/session-launch-contract.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";

/** What a dispatcher asks again of a saved creation, right before it starts. */
const main = toUrlProjectId("/work/app");
const worktree = "/work/app-feature";
let dataDir: string;
let metadata: SessionMetadataService;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "ya-creation-requests-"));
  metadata = createTestSessionMetadataService(dataDir);
  await metadata.initialize();
});

afterEach(async () => {
  closeTestDiscoveryDatabases();
  await rm(dataDir, { recursive: true, force: true });
});

it("starts nothing in a worktree whose grant was revoked while it waited", async () => {
  const grantsFor = (newSessionProjects: string[]): LimitedUserGrants => ({
    newSessionProjects,
    joinProjects: [],
    viewProjects: [],
    joinStaleOffsetMinutes: 0,
    lock: {},
  });
  let grants = grantsFor([main, toUrlProjectId(worktree)]);
  const { creationForRequest } = createSessionCreationRequests({
    sessionMetadataService: metadata,
    getLimitedUserGrants: () => grants,
  });
  let creation!: NonNullable<SessionLaunchOptions["creation"]>;
  const app = new Hono<{
    Variables: Record<typeof PRINCIPAL_VARIABLE, Principal>;
  }>();
  app.get("/", (c) => {
    c.set(PRINCIPAL_VARIABLE, {
      kind: "limited",
      username: "archer",
      grants,
      switched: false,
      locked: false,
      via: "direct",
    });
    creation = creationForRequest(c, undefined);
    return c.body(null);
  });
  await app.request("/");
  const saved = metadata.creations.admit({
    requestId: "worktree-request",
    context: creation.context,
    request: {
      projectId: main,
      projectPath: worktree,
      worktreePath: worktree,
      provider: "claude",
      message: "next",
      settings: {
        permissionMode: "default",
        requestedModel: null,
        serviceTier: null,
        thinking: null,
        effort: null,
      },
      launch: snapshotCreationLaunch({
        sandboxLevel: "project-write",
        sandboxNetworkFirewall: true,
      }),
    },
  });
  await creation.authorize(saved);

  for (const kept of [[main], [toUrlProjectId(worktree)]]) {
    grants = grantsFor(kept);
    await expect(creation.authorize(saved)).rejects.toThrow(
      "can no longer create sessions in this project",
    );
  }
});
