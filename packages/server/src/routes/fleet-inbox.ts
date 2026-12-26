import { createHash } from "node:crypto";
import {
  isYaSessionId,
  type FleetInboxEvent,
  type FleetInboxResponse,
} from "@yep-anywhere/shared";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { SUPERUSER } from "../auth/principal.js";
import { receiptSchema } from "../core-api/command-contracts.js";
import { CoreApiError } from "../core-api/errors.js";
import type { ApiReadPort } from "../core-api/read-port.js";
import {
  pendingRequestsSchema,
  respondRequest,
} from "../core-api/session-control-contracts.js";
import type { FleetInboxService } from "../services/fleet-inbox.js";
import {
  LimitedJsonBodyError,
  readLimitedJsonObject,
} from "./limited-json-body.js";

const refresh = z.strictObject({
  serverId: z.string().min(1).max(128).optional(),
});
const answer = respondRequest.omit({ requestId: true });
const encoder = new TextEncoder();
function frame(event: FleetInboxEvent) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function events(
  fleet: FleetInboxService,
  initial: FleetInboxResponse,
  signal: AbortSignal,
  authorized: () => boolean,
) {
  let stop = () => {};
  let flush = () => {};
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let heartbeat: ReturnType<typeof setTimeout>;
      let unsubscribe = () => {};
      // A slow client keeps only a revision hint behind its queued frame.
      let pending = 0;
      stop = () => {
        if (closed) return;
        closed = true;
        clearTimeout(heartbeat);
        signal.removeEventListener("abort", stop);
        unsubscribe();
        if (cancelled) return;
        try {
          controller.close();
        } catch {
          // The stream already closed or errored on its own.
        }
      };
      // A full queue reports zero or less, and an errored stream null.
      const writable = () => (controller.desiredSize ?? 0) > 0;
      function write(data: string) {
        if (closed || !authorized()) return stop();
        try {
          controller.enqueue(encoder.encode(data));
        } catch {
          stop();
        }
      }
      function beat() {
        heartbeat = setTimeout(tick, 15000);
        heartbeat.unref?.();
      }
      flush = () => {
        if (pending && writable()) {
          write(frame({ type: "fleet-updated", revision: pending }));
          pending = 0;
        }
      };
      function tick() {
        if (!authorized()) return stop();
        if (writable()) write(": keepalive\n\n");
        if (!closed) beat();
      }
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      const since = initial.revision;
      write(frame({ type: "fleet-snapshot", snapshot: initial }));
      if (closed) return;
      unsubscribe = fleet.subscribe(
        {
          close: stop,
          changed(revision, hosts) {
            if (revision <= since) return;
            if (!writable()) {
              pending = revision;
              return;
            }
            pending = 0;
            write(
              hosts
                .map((host) =>
                  frame({ type: "fleet-host-status", revision, host }),
                )
                .join("") + frame({ type: "fleet-updated", revision }),
            );
          },
        },
        since,
      );
      // Subscribing can deliver at once, and that write can end the stream.
      if (closed) unsubscribe();
      else beat();
    },
    pull() {
      flush();
    },
    cancel() {
      cancelled = true;
      stop();
    },
  });
  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  });
}

function segment(value: string) {
  if (!isYaSessionId(value) || value === "." || value === "..")
    throw new CoreApiError(
      "invalid_request",
      "Invalid session or request id",
      400,
    );
  return value;
}

export function createFleetInboxRoutes(
  fleet: FleetInboxService,
  api: { read: ApiReadPort },
  ownerBinding: (c: Context) => string | null,
) {
  const routes = new Hono();
  routes.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!ownerBinding(c))
      return c.json(
        {
          error: { code: "forbidden", message: "Authenticated owner required" },
        },
        403,
      );
    await next();
    return;
  });
  routes.onError((error, c) => {
    if (error instanceof CoreApiError)
      return c.json(
        { error: { code: error.code, message: error.message } },
        error.status,
      );
    if (error instanceof LimitedJsonBodyError || error instanceof z.ZodError)
      return c.json(
        {
          error: { code: "invalid_request", message: "Invalid fleet request" },
        },
        400,
      );
    return c.json(
      {
        error: {
          code: "controller_unavailable",
          message: "Fleet request failed",
        },
      },
      503,
    );
  });
  routes.get("/inbox", async (c) => c.json(await fleet.snapshot()));
  routes.get("/events", async (c) => {
    const owner = ownerBinding(c);
    return events(
      fleet,
      await fleet.snapshot(),
      c.req.raw.signal,
      () => !!owner && ownerBinding(c) === owner,
    );
  });
  routes.post("/refresh", async (c) => {
    const { serverId } = refresh.parse(
      await readLimitedJsonObject(c.req.raw, 1024),
    );
    fleet.refreshPeer(serverId);
    return c.json({ ok: true });
  });
  routes.get("/servers/:serverId/sessions/:sessionId/requests", async (c) => {
    const { serverId, sessionId } = c.req.param();
    const result = await api.read("requests", SUPERUSER, {
      serverId,
      sessionId: segment(sessionId),
      ownerAuthenticated: true,
      signal: c.req.raw.signal,
    });
    return c.json(pendingRequestsSchema.parse(result));
  });
  routes.post(
    "/servers/:serverId/sessions/:sessionId/requests/:requestId/response",
    async (c) => {
      const { serverId, sessionId, requestId } = c.req.param();
      const { response } = answer.parse(
        await readLimitedJsonObject(c.req.raw, 1024),
      );
      // The pending id names the provider request. A separate, stable command
      // key lets a lost reply be recovered without answering it twice.
      const key = createHash("sha256")
        .update(JSON.stringify(["fleet", sessionId, requestId]))
        .digest("hex");
      const result = await api.read("respond", SUPERUSER, {
        serverId,
        sessionId: segment(sessionId),
        pendingRequestId: segment(requestId),
        ownerAuthenticated: true,
        signal: c.req.raw.signal,
        body: { requestId: key, response },
      });
      fleet.refreshPeer(serverId);
      const receipt = receiptSchema.parse(result);
      const { authentication: _proof, ...creator } = receipt.creator;
      return c.json({ ...receipt, creator });
    },
  );
  return routes;
}
