import { toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import {
  PRINCIPAL_VARIABLE,
  type Principal,
  SUPERUSER,
} from "../../src/auth/principal.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createSessionsRoutes } from "../../src/routes/sessions.js";
import type { SessionsDeps } from "../../src/routes/sessions-deps.js";
import type { ISessionReader } from "../../src/sessions/types.js";

it("keeps a superuser's host links out of the child session a limited user reads next", async () => {
  const project = { id: toUrlProjectId("/work/app"), path: "/work/app" };
  const text = "Wrote /srv/host-secret.txt today";
  // A reader may hand out the message objects it caches.
  const messages = [
    {
      uuid: "m1",
      type: "assistant",
      isSubagent: true,
      message: { role: "assistant", content: [{ type: "text", text }] },
    },
  ];
  const routes = createSessionsRoutes({
    supervisor: {
      getProcessForSession: () => null,
      wasEverOwned: () => false,
    } as unknown as SessionsDeps["supervisor"],
    scanner: {
      getProject: async () => project,
      getOrCreateProject: async () => project,
    } as unknown as ProjectScanner,
    readerFactory: () =>
      ({
        getSessionSummary: vi.fn(async () => null),
        getAgentSession: async () => ({
          messages: messages.map((message) => ({ ...message })),
          status: "completed",
        }),
      }) as unknown as ISessionReader,
    resolveAbsoluteFilePaths: async (paths) => new Set(paths),
  });
  const render = async (principal: Principal) => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set(PRINCIPAL_VARIABLE as never, principal as never);
      await next();
    });
    app.route("/", routes);
    const response = await app.request(
      `/projects/${project.id}/sessions/parent/agents/child`,
    );
    expect(response.status).toBe(200);
    return JSON.stringify(
      (
        (await response.json()) as {
          messages: unknown;
        }
      ).messages,
    );
  };

  const cached = structuredClone(messages);
  expect(await render(SUPERUSER)).toContain("<a ");
  expect(messages).toEqual(cached);
  const limited = await render({ kind: "limited" } as Principal);
  expect(limited).toContain("host-secret.txt");
  expect(limited).not.toContain("<a ");
});
