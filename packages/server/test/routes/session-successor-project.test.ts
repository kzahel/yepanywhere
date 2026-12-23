import { toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  type Principal,
  PRINCIPAL_VARIABLE,
} from "../../src/auth/principal.js";
import {
  createSessionsRoutes,
  type SessionsDeps,
} from "../../src/routes/sessions.js";

const own = toUrlProjectId("/work/own");
const other = toUrlProjectId("/work/other");
const LIMITED = { kind: "limited", username: "bob" } as Principal;

/**
 * Asks for a successor through the URL's project. The project lookup is the
 * first thing past the guard, so its call says whether anything started.
 */
async function successor(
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
  expect(response.status).toBe(404);
  return getOrCreateProject.mock.calls.length > 0 ? "proceeds" : "refused";
}

describe.each(["stale-handoff", "fork", "clone"])("%s", (action) => {
  it.each([
    ["pinned", { metadata: { workingProjectId: own } }],
    ["running", { liveProject: own }],
  ])(
    "starts only in the project a %s session belongs to",
    async (_, source) => {
      expect(await successor(action, own, source)).toBe("proceeds");
      expect(await successor(action, other, source)).toBe("refused");
    },
  );

  it("exempts a recorded sandbox project for the superuser only", async () => {
    const source = {
      metadata: {
        workingProjectId: own,
        sandboxLevel: "project-write",
        sandboxProjectPath: "/work/own",
      },
    };
    expect(await successor(action, other, source)).toBe("proceeds");
    expect(await successor(action, other, source, LIMITED)).toBe("refused");
    expect(await successor(action, own, source, LIMITED)).toBe("proceeds");
  });
});
