import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LimitedUserGrants, UrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  type Principal,
  PRINCIPAL_VARIABLE,
} from "../../src/auth/principal.js";
import { encodeProjectId } from "../../src/projects/paths.js";
import { createSessionsRoutes } from "../../src/routes/sessions.js";
import type { SessionsDeps } from "../../src/routes/sessions-deps.js";
import { canCreateSymlinks } from "../utils/symlink-support.js";

const own = encodeProjectId("/work/own");
const other = encodeProjectId("/work/other");

const limited = (...newSessionProjects: UrlProjectId[]) =>
  ({
    kind: "limited",
    username: "bob",
    grants: {
      newSessionProjects,
      joinProjects: [],
      viewProjects: [],
    } as unknown as LimitedUserGrants,
  }) as Principal;
const LIMITED = limited(own, other);

/**
 * Starts from a session through the URL's project. The project lookup is the
 * first thing past the guard, so its call says whether anything started.
 */
async function start(
  action: string,
  urlProject: string,
  source: { metadata?: object; liveProject?: string },
  principal?: Principal,
) {
  const getOrCreateProject = vi.fn(async () => null);
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (principal) c.set(PRINCIPAL_VARIABLE as never, principal as never);
    await next();
  });
  app.route(
    "/",
    createSessionsRoutes({
      supervisor: {
        getProcessForSession: () =>
          source.liveProject ? { projectId: source.liveProject } : undefined,
      },
      scanner: { getOrCreateProject },
      sessionMetadataService: {
        getMetadata: () => source.metadata,
        getExecutor: () => undefined,
      },
    } as unknown as SessionsDeps),
  );
  const response = await app.request(
    `/projects/${urlProject}/sessions/s1/${action}`,
    { method: "POST", body: "{}" },
  );
  if (getOrCreateProject.mock.calls.length > 0) return "proceeds";
  expect([403, 404]).toContain(response.status);
  return response.status;
}

const SUCCESSORS = ["stale-handoff", "fork", "clone"];

describe.each(SUCCESSORS)("%s", (action) => {
  it.each([
    ["pinned", { metadata: { workingProjectId: own } }],
    ["running", { liveProject: own }],
  ])(
    "starts only in the project a %s session belongs to",
    async (_, source) => {
      for (const principal of [undefined, LIMITED]) {
        expect(await start(action, own, source, principal)).toBe("proceeds");
        expect(await start(action, other, source, principal)).toBe(404);
      }
    },
  );

  it("takes a moved session's recorded addresses from the superuser only", async () => {
    const unrelated = encodeProjectId("/work/unrelated");
    const bob = limited(own, other, unrelated);
    for (const metadata of [
      // Never sandboxed: `other` is where its transcript lies.
      { workingProjectId: own, transcriptProjectId: other },
      {
        workingProjectId: own,
        sandboxLevel: "project-write",
        sandboxProjectPath: "/work/other",
      },
    ]) {
      expect(await start(action, own, { metadata })).toBe("proceeds");
      expect(await start(action, other, { metadata })).toBe("proceeds");
      expect(await start(action, unrelated, { metadata })).toBe(404);
      expect(await start(action, own, { metadata }, bob)).toBe("proceeds");
      expect(await start(action, other, { metadata }, bob)).toBe(404);
      expect(await start(action, unrelated, { metadata }, bob)).toBe(404);
    }
  });

  it.runIf(canCreateSymlinks)(
    "takes a link to the project from the superuser only",
    async () => {
      const dir = await realpath(await mkdtemp(join(tmpdir(), "ya-alias-")));
      try {
        await mkdir(join(dir, "project"));
        await symlink(join(dir, "project"), join(dir, "link"), "dir");
        const project = encodeProjectId(join(dir, "project"));
        const link = encodeProjectId(join(dir, "link"));
        const source = { metadata: { workingProjectId: project } };
        const bob = limited(project, link);
        expect(await start(action, link, source)).toBe("proceeds");
        expect(await start(action, link, source, bob)).toBe(404);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("takes another spelling of the same Windows path from anyone", async () => {
    const source = {
      metadata: { workingProjectId: encodeProjectId("C:\\Work\\Own") },
    };
    const spelling = encodeProjectId("c:/work/own");
    const sibling = encodeProjectId("c:/work/owned");
    const bob = limited(spelling, sibling);
    for (const principal of [undefined, bob]) {
      expect(await start(action, spelling, source, principal)).toBe("proceeds");
      expect(await start(action, sibling, source, principal)).toBe(404);
    }
  });
});

it.each([...SUCCESSORS, "resume", "reactivate"])(
  "%s of a moved sandboxed session needs a grant where it runs",
  async (action) => {
    const source = {
      metadata: {
        workingProjectId: own,
        transcriptProjectId: other,
        sandboxLevel: "project-write",
        sandboxProjectPath: "/work/other",
      },
    };
    expect(await start(action, own, source)).toBe("proceeds");
    expect(await start(action, own, source, limited(own))).toBe(403);
    expect(await start(action, own, source, LIMITED)).toBe("proceeds");
  },
);
