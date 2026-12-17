import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AgentAuthRouter } from "../services/AgentAuthRouter.js";
import { isRouterId } from "../services/router-launch-selection.js";
import { readLimitedJsonObject } from "./limited-json-body.js";

const provider = z.enum(["claude", "codex", "antigravity"]);
const label = z.string().max(200);
const identifier = z.string().refine(isRouterId);
const selection = z.strictObject({ provider });
const local = z.strictObject({
  socketPath: z.string().min(1).max(1024).optional(),
  label: label.optional(),
  connectionId: identifier.optional(),
});
const hosted = z.strictObject({
  url: z.string().min(1).max(2048),
  name: z.string().max(120).optional(),
  label: label.optional(),
});
const connectionUpdate = z
  .strictObject({
    label: label.nullable().optional(),
    isDefault: z.literal(true).optional(),
  })
  .refine(({ label, isDefault }) => label !== undefined || isDefault === true);
const overview = z.strictObject({
  poolId: identifier.optional(),
  model: z.string().min(1).max(4096).optional(),
  policy: identifier.optional(),
});
const refresh = overview
  .omit({ policy: true })
  .extend({ accountId: identifier });
const poolRevision = z.strictObject({
  id: identifier,
  revision: z.int().nonnegative(),
});
const poolInput = poolRevision.extend({
  name: label,
  provider,
  accountIds: z.array(identifier),
  policy: identifier,
});

function jsonBody<T>(
  schema: z.ZodType<T>,
  handle: (body: T, c: Context) => unknown,
) {
  return async (c: Context) => {
    const input = await readLimitedJsonObject(c.req.raw, 256 * 1024).catch(
      () => undefined,
    );
    const parsed = schema.safeParse(input);
    if (!parsed.success)
      return c.json({ error: "Invalid router request" }, 400);
    return c.json(await handle(parsed.data, c));
  };
}

export function registerAgentAuthRouterMultiRoutes(
  routes: Hono,
  router: AgentAuthRouter,
) {
  routes.get("/agent-auth-router/connections", (c) =>
    c.json(router.summaries()),
  );
  routes.get("/agent-auth-router/connections/recovery", async (c) =>
    c.json(await router.recoveryAll()),
  );
  routes.post(
    "/agent-auth-router/connections/selection",
    jsonBody(selection, ({ provider }) => router.selectionAll(provider)),
  );
  routes.post(
    "/agent-auth-router/connections/local",
    jsonBody(local, ({ socketPath, label, connectionId }) =>
      router.connect(socketPath, { label, connectionId }),
    ),
  );
  routes.post(
    "/agent-auth-router/connections/hosted",
    jsonBody(hosted, ({ url, name, label }) =>
      router.connectHosted(url, name, label),
    ),
  );
  routes.patch(
    "/agent-auth-router/connections/:id",
    jsonBody(connectionUpdate, async ({ label, isDefault }, c) => {
      const id = c.req.param("id")!;
      const renamed =
        label !== undefined
          ? await router.renameConnection(id, label)
          : undefined;
      return isDefault ? router.setDefaultRouter(id) : renamed;
    }),
  );
  routes.post("/agent-auth-router/connections/:id/disconnect", async (c) =>
    c.json(await router.disconnect(c.req.param("id"))),
  );
  routes.post("/agent-auth-router/connections/:id/cancel", async (c) =>
    c.json(await router.cancelPairing(c.req.param("id"))),
  );
  routes.get("/agent-auth-router/connections/:id/pairing", async (c) =>
    c.json(await router.pairingStatus(c.req.param("id"))),
  );
  routes.post(
    "/agent-auth-router/connections/:id/retry-cancellations",
    async (c) => c.json(await router.retryCancellations(c.req.param("id"))),
  );
  routes.post(
    "/agent-auth-router/connections/:id/overview",
    jsonBody(overview, (body, c) => router.overview(body, c.req.param("id"))),
  );
  routes.post(
    "/agent-auth-router/connections/:id/overview/refresh",
    jsonBody(refresh, (body, c) =>
      router.refreshOverview(body, c.req.param("id")),
    ),
  );
  routes.post(
    "/agent-auth-router/connections/:id/pools/save",
    jsonBody(poolInput, (body, c) => router.savePool(body, c.req.param("id"))),
  );
  routes.post(
    "/agent-auth-router/connections/:id/pools/remove",
    jsonBody(poolRevision, (body, c) =>
      router.removePool(body, c.req.param("id")),
    ),
  );
}
