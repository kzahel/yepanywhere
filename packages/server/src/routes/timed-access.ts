import { parseTimedAccessSettings } from "@yep-anywhere/shared";
import { type Context, type Env, Hono } from "hono";
import { getLogger } from "../logging/logger.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import {
  type ActionResult,
  TimedAccessService,
} from "../timed-access/TimedAccessService.js";
import { writeAskpass } from "../timed-access/askpass.js";
import { startWaitServer } from "../timed-access/wait-server.js";
import type { EventBus } from "../watcher/EventBus.js";
import {
  LimitedJsonBodyError,
  readLimitedJsonObject,
} from "./limited-json-body.js";

const MAX_CODE_BODY = 1024;
const MAX_SETTINGS_BODY = 128 * 1024;

const FAILURE_STATUS = {
  unknown: 404,
  busy: 409,
  invalid: 400,
  failed: 502,
} as const;

/**
 * Superuser only: limited users are refused by the default-deny route policy.
 * Responses never carry a code, and a refused body is never echoed or logged.
 */
export function createTimedAccessRoutes(service: TimedAccessService) {
  const routes = new Hono();
  routes.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });
  routes.onError((error, c) =>
    error instanceof LimitedJsonBodyError
      ? c.json(
          { error: "Invalid request body" },
          error.failure === "too-large" ? 413 : 400,
        )
      : c.json({ error: "Timed access failed" }, 500),
  );
  const answer = async (c: Context, result: ActionResult) => {
    const snapshot = await service.snapshot();
    return result.ok
      ? c.json({ snapshot })
      : c.json(
          { error: result.reason, snapshot },
          FAILURE_STATUS[result.reason],
        );
  };
  routes.get("/status", async (c) => c.json(await service.snapshot()));
  routes.get("/settings", (c) => c.json(service.settings()));
  routes.put("/settings", async (c) => {
    const body = await readLimitedJsonObject(c.req.raw, MAX_SETTINGS_BODY);
    const parsed = parseTimedAccessSettings(body);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    await service.configure(parsed.settings);
    return c.json(service.settings());
  });
  routes.post("/:id/open", async (c) => {
    const body = await readLimitedJsonObject(c.req.raw, MAX_CODE_BODY);
    if (
      typeof body.code !== "string" ||
      (body.hours !== undefined && typeof body.hours !== "number")
    )
      return c.json({ error: "A code is required" }, 400);
    const result = await service.open(c.req.param("id"), body.code, body.hours);
    return answer(c, result);
  });
  routes.post("/:id/close", async (c) =>
    answer(c, await service.close(c.req.param("id"))),
  );
  routes.post("/:id/decline", async (c) =>
    service.decline(c.req.param("id"))
      ? c.json({ snapshot: await service.snapshot() })
      : c.json({ error: "unknown" }, 404),
  );
  return routes;
}

/** Mounts the routes and the socket waiting commands use. */
export function mountTimedAccess<E extends Env>(
  app: Hono<E>,
  host: { serverSettingsService?: ServerSettingsService; eventBus?: EventBus },
  dataDir: string,
): { dispose(): Promise<void> } | undefined {
  if (!host.serverSettingsService) return undefined;
  const service = new TimedAccessService({
    settings: host.serverSettingsService,
    eventBus: host.eventBus,
    askpassPath: () => writeAskpass(dataDir),
  });
  app.route("/api/timed-access", createTimedAccessRoutes(service));
  // Only the socket of an enabled feature exists; turning the feature on
  // starts it, and it then answers "unavailable" if turned off again.
  let waitServer: ReturnType<typeof startWaitServer> | undefined;
  const sync = () => {
    if (waitServer || !service.settings().enabled) return;
    waitServer = startWaitServer(dataDir, service).catch((error: unknown) => {
      getLogger().warn(
        { component: "timed-access", error },
        "Commands cannot wait for a timed access: its socket did not open",
      );
      return null;
    });
  };
  sync();
  const unsubscribe = host.serverSettingsService.onSettingsChanged(sync);
  return {
    async dispose() {
      unsubscribe();
      await (await waitServer)?.close();
    },
  };
}
