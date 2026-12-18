import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { decideLimitedRoute } from "../src/auth/limitedUserPolicy.js";
import { createAgentAuthRouterRoutes } from "../src/routes/agent-auth-router.js";
import { AgentAuthRouter } from "../src/services/AgentAuthRouter.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "./utils/session-metadata-database.js";

const cleanups: (() => Promise<void>)[] = [];
const hasOpenSsl =
  spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  closeTestDiscoveryDatabases();
});

const SAMPLE_OVERVIEW = {
  observedAt: "2026-12-18T10:00:00.000Z",
  quotaFreshSeconds: 120,
  pools: [
    {
      id: "pool-1",
      name: "Work Claude",
      provider: "claude",
      accountIds: ["acct-1"],
      policy: "weekly-pace",
      revision: 1,
      bindings: [],
    },
  ],
  accounts: [
    {
      id: "acct-1",
      displayName: "Work Primary",
      provider: "claude",
      enabled: true,
      renewal: "manual",
      home: "/secret/home/acct-1",
      credentialStore: "/secret/store.json",
      loginExpiresAt: "2026-12-20T12:00:00.000Z",
      freshness: "fresh",
      models: [],
      catalogAt: "2026-12-18T10:00:00.000Z",
      attemptedAt: "2026-12-18T10:00:00.000Z",
      error: null,
      quota: {
        observedAt: "2026-12-18T10:00:00.000Z",
        source: "probe",
        limitResets: {
          observedAt: "2026-12-18T10:00:00.000Z",
          available: 2,
          resets: [
            {
              label: "5h reset",
              available: 2,
              total: 3,
              expiresAt: "2026-12-19T00:00:00.000Z",
              usableNow: true,
            },
          ],
        },
      },
      windows: [
        {
          bucket: "five_hour",
          windowMinutes: 300,
          usedPercent: 42,
          remainingPercent: 58,
          resetsAt: "2026-12-18T13:00:00.000Z",
          scope: "all",
        },
      ],
    },
  ],
};

function makeSnapshot(range = "1h") {
  return {
    integrationId: "int-1",
    integrationName: "Yep Anywhere",
    grantAll: true,
    showFableQuota: false,
    limitResetsEnabled: true,
    range,
    overview: structuredClone(SAMPLE_OVERVIEW),
    live: {
      at: 1797590400000,
      scopes: {
        all: {
          active: 2,
          rate: { input: 100, cacheRead: 200, cacheWrite: 0, output: 40 },
          minute: {
            requests: 5,
            errors: 0,
            input: 600,
            cacheRead: 1800,
            cacheWrite: 0,
            output: 300,
          },
        },
      },
      quota: {},
      quotaAt: {},
      quotaChecking: [],
    },
    requests: [],
    sessions: [],
    activity: { bucketMs: 60_000, accounts: { "acct-1": [10, 20, 30] } },
    cost: { total: 4.25, estimated: true, unpriced: 0 },
  };
}

async function localDashboardFixture(
  options: {
    advertiseTelemetry?: boolean;
    dashboardStatus?: number;
    streamStatus?: number;
    emitRevoked?: boolean;
    extraStreamFrames?: string[];
    onStreamSocket?: (
      req: http.IncomingMessage,
      res: http.ServerResponse,
    ) => void;
  } = {},
) {
  const {
    advertiseTelemetry = true,
    dashboardStatus = 200,
    streamStatus = 200,
    emitRevoked = false,
    extraStreamFrames = [],
    onStreamSocket,
  } = options;
  const root = await mkdtemp(join(tmpdir(), "ya-dash-local-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const socketPath = join(root, "control.sock");
  const requests: {
    method: string;
    url: string;
    body: Record<string, unknown>;
    authorization?: string;
  }[] = [];
  let streamClosedResolve!: () => void;
  const streamClosed = new Promise<void>((resolve) => {
    streamClosedResolve = resolve;
  });
  let streamOpenCount = 0;

  const server = http.createServer(async (req, res) => {
    if (req.url?.startsWith("/v1/dashboard/stream")) {
      requests.push({
        method: req.method ?? "GET",
        url: req.url,
        body: {},
        authorization: req.headers.authorization,
      });
      if (streamStatus !== 200) {
        res.statusCode = streamStatus;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      streamOpenCount++;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
      });
      if (onStreamSocket) {
        req.on("close", () => {
          streamClosedResolve();
        });
        onStreamSocket(req, res);
        return;
      }
      const range =
        new URL(req.url, "http://localhost").searchParams.get("range") ?? "1h";
      res.write(
        `event: snapshot\ndata: ${JSON.stringify(makeSnapshot(range))}\n\n`,
      );
      for (const frame of extraStreamFrames) {
        res.write(frame);
      }
      res.write(
        `event: live\ndata: ${JSON.stringify(makeSnapshot(range).live)}\n\n`,
      );
      if (emitRevoked) {
        res.write("event: revoked\ndata: {}\n\n");
      }
      req.on("close", () => {
        streamClosedResolve();
      });
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as Record<
      string,
      unknown
    >;
    requests.push({
      method: req.method ?? "GET",
      url: req.url ?? "",
      body,
      authorization: req.headers.authorization,
    });
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/info") {
      res.end(
        JSON.stringify({
          protocol: 1,
          routerId: "local-dash-router",
          inferenceOrigin: "http://127.0.0.1:8417",
          capabilities: [
            "manual-bindings",
            "pools-v1",
            "router-owned-pools-v1",
            ...(advertiseTelemetry ? ["dashboard-telemetry-v1"] : []),
          ],
        }),
      );
      return;
    }
    if (req.url === "/v1/pair") {
      res.end("{}");
      return;
    }
    if (req.url === "/v1/overview") {
      res.end(JSON.stringify(structuredClone(SAMPLE_OVERVIEW)));
      return;
    }
    if (req.url === "/v1/dashboard") {
      if (dashboardStatus !== 200) {
        res.statusCode = dashboardStatus;
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      res.end(
        JSON.stringify(
          makeSnapshot(typeof body.range === "string" ? body.range : "1h"),
        ),
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  await chmod(socketPath, 0o600);
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );

  const metadata = createTestSessionMetadataService(root);
  await metadata.initialize();
  const router = new AgentAuthRouter(root, metadata);
  const connection = await router.connect(socketPath, { label: "Local" });
  const app = new Hono().route("/api", createAgentAuthRouterRoutes(router));
  return {
    app,
    router,
    connectionId: connection.id!,
    socketPath,
    requests,
    streamClosed,
    getStreamOpenCount: () => streamOpenCount,
  };
}

describe("agent-auth-router dashboard proxy routes", () => {
  it("proxies POST /dashboard, sanitizes account paths, and passes through loginExpiresAt and limitResets", async () => {
    const fixture = await localDashboardFixture();
    const res = await fixture.app.request(
      `/api/agent-auth-router/connections/${fixture.connectionId}/dashboard`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ range: "24h" }),
      },
    );
    expect(res.status).toBe(200);
    const text = await res.clone().text();
    expect(text).not.toContain("aar_ctl_");
    expect(text).not.toContain(fixture.socketPath);
    expect(text).not.toContain("/secret/home");
    expect(text).not.toContain("/secret/store.json");

    const data = await res.json();
    expect(data.telemetrySupported).toBe(true);
    expect(data.range).toBe("24h");
    expect(data.grantAll).toBe(true);
    expect(data.overview.accounts[0].loginExpiresAt).toBe(
      "2026-12-20T12:00:00.000Z",
    );
    expect(data.overview.accounts[0].quota.limitResets).toEqual(
      SAMPLE_OVERVIEW.accounts[0]!.quota.limitResets,
    );
    expect(data.overview.accounts[0].home).toBeUndefined();
    expect(data.overview.accounts[0].credentialStore).toBeUndefined();

    const upstream = fixture.requests.find((r) => r.url === "/v1/dashboard");
    expect(upstream?.body).toEqual({ range: "24h" });
    expect(upstream?.authorization).toMatch(/^Bearer aar_ctl_/);
  });

  it("passes loginExpiresAt and quota.limitResets through /overview while stripping filesystem paths", async () => {
    const fixture = await localDashboardFixture({ advertiseTelemetry: false });
    const res = await fixture.app.request(
      `/api/agent-auth-router/connections/${fixture.connectionId}/overview`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.accounts[0].loginExpiresAt).toBe("2026-12-20T12:00:00.000Z");
    expect(data.accounts[0].quota.limitResets.available).toBe(2);
    expect(data.accounts[0].home).toBeUndefined();
    expect(data.accounts[0].credentialStore).toBeUndefined();
  });

  it("falls back cleanly to /v1/overview when AAR lacks dashboard-telemetry-v1 or returns 404", async () => {
    for (const opts of [
      { advertiseTelemetry: false },
      { advertiseTelemetry: true, dashboardStatus: 404 },
    ]) {
      const fixture = await localDashboardFixture(opts);
      const res = await fixture.app.request(
        `/api/agent-auth-router/connections/${fixture.connectionId}/dashboard`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ range: "30d" }),
        },
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.telemetrySupported).toBe(false);
      expect(data.range).toBe("30d");
      expect(data.overview.accounts[0].id).toBe("acct-1");
      expect(data.overview.accounts[0].home).toBeUndefined();
    }
  });

  it("streams sanitized SSE frames and aborts the upstream AAR request immediately on client disconnect", async () => {
    const fixture = await localDashboardFixture();
    const controller = new AbortController();
    const res = await fixture.app.request(
      `/api/agent-auth-router/connections/${fixture.connectionId}/dashboard/stream?range=24h`,
      { signal: controller.signal },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-accel-buffering")).toBe("no");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    while (!received.includes("event: live")) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
    expect(received).toContain("event: snapshot");
    expect(received).toContain("event: live");
    expect(received).not.toContain("/secret/home");
    expect(received).not.toContain("/secret/store.json");
    expect(received).not.toContain("aar_ctl_");
    expect(received).toContain("2026-12-20T12:00:00.000Z");

    // Client disconnect must immediately destroy the upstream AAR stream.
    controller.abort();
    await reader.cancel();
    await Promise.race([
      fixture.streamClosed,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("Upstream stream did not close")),
          2000,
        ),
      ),
    ]);
    expect(fixture.getStreamOpenCount()).toBe(1);
  });

  it("closes SSE stream after forwarding event: revoked", async () => {
    const fixture = await localDashboardFixture({ emitRevoked: true });
    const res = await fixture.app.request(
      `/api/agent-auth-router/connections/${fixture.connectionId}/dashboard/stream`,
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("event: revoked");
    await Promise.race([
      fixture.streamClosed,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("Upstream stream did not close")),
          2000,
        ),
      ),
    ]);
  });

  it("returns 404 on /dashboard/stream when AAR does not support telemetry", async () => {
    for (const opts of [
      { advertiseTelemetry: false },
      { advertiseTelemetry: true, streamStatus: 404 },
    ]) {
      const fixture = await localDashboardFixture(opts);
      const res = await fixture.app.request(
        `/api/agent-auth-router/connections/${fixture.connectionId}/dashboard/stream`,
      );
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.telemetrySupported).toBe(false);
    }
  });

  it("propagates code: revoked when upstream AAR returns 401 on /dashboard and /dashboard/stream", async () => {
    const fixture = await localDashboardFixture({
      dashboardStatus: 401,
      streamStatus: 401,
    });
    const postRes = await fixture.app.request(
      `/api/agent-auth-router/connections/${fixture.connectionId}/dashboard`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ range: "1h" }),
      },
    );
    expect(postRes.status).toBe(409);
    const postBody = await postRes.json();
    expect(postBody.code).toBe("revoked");

    const streamRes = await fixture.app.request(
      `/api/agent-auth-router/connections/${fixture.connectionId}/dashboard/stream`,
    );
    expect(streamRes.status).toBe(409);
    const streamBody = await streamRes.json();
    expect(streamBody.code).toBe("revoked");
  });

  it("drops unknown or unparseable SSE events while forwarding allowlisted events and keepalives", async () => {
    const fixture = await localDashboardFixture({
      emitRevoked: true,
      extraStreamFrames: [
        ": keepalive\n\n",
        'event: debug_internal\ndata: {"secret":"/etc/shadow"}\n\n',
        'data: {"noEventName":true}\n\n',
        "event: snapshot\ndata: {not-valid-json\n\n",
        "event: live\ndata: [1,2,3]\n\n",
      ],
    });
    const res = await fixture.app.request(
      `/api/agent-auth-router/connections/${fixture.connectionId}/dashboard/stream`,
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(": keepalive");
    expect(body).toContain("event: snapshot");
    expect(body).toContain("event: live");
    expect(body).toContain("event: revoked");
    expect(body).not.toContain("debug_internal");
    expect(body).not.toContain("/etc/shadow");
    expect(body).not.toContain("noEventName");
    expect(body).not.toContain("not-valid-json");
  });

  it("pauses upstream under backpressure and resumes on downstream pull", async () => {
    let serverRes: http.ServerResponse | undefined;
    const fixture = await localDashboardFixture({
      onStreamSocket: (_req, res) => {
        serverRes = res;
        // Write two frames large enough to exceed the small test highWaterMark.
        const payload = JSON.stringify({
          ...makeSnapshot("1h").live,
          pad: "x".repeat(512),
        });
        res.write(`event: live\ndata: ${payload}\n\n`);
        res.write(`event: live\ndata: ${payload}\n\n`);
      },
    });

    const controller = new AbortController();
    const opened = await fixture.router.openDashboardStream(
      "1h",
      fixture.connectionId,
      controller.signal,
      { highWaterMarkBytes: 128, slowConsumerTimeoutMs: 5_000 },
    );
    expect(opened.supported).toBe(true);
    if (!opened.supported) throw new Error("Expected open stream");

    const reader = opened.stream.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toContain("event: live");

    const second = await reader.read();
    expect(second.done).toBe(false);
    expect(decoder.decode(second.value)).toContain("event: live");

    // Push a third event after pull() resumed the upstream socket.
    serverRes!.write("event: revoked\ndata: {}\n\n");
    const third = await reader.read();
    expect(decoder.decode(third.value)).toContain("event: revoked");
    const end = await reader.read();
    expect(end.done).toBe(true);
    await fixture.streamClosed;
  });

  it("rejects invalid ranges with 400", async () => {
    const fixture = await localDashboardFixture();
    const postRes = await fixture.app.request(
      `/api/agent-auth-router/connections/${fixture.connectionId}/dashboard`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ range: "99y" }),
      },
    );
    expect(postRes.status).toBe(400);

    const streamRes = await fixture.app.request(
      `/api/agent-auth-router/connections/${fixture.connectionId}/dashboard/stream?range=99y`,
    );
    expect(streamRes.status).toBe(400);
  });

  it("denies dashboard proxy routes to limited users under default-deny", () => {
    for (const [method, path] of [
      ["POST", "/api/agent-auth-router/connections/conn-1/dashboard"],
      ["GET", "/api/agent-auth-router/connections/conn-1/dashboard/stream"],
    ] as const) {
      expect(decideLimitedRoute({ method, path })).toEqual({ kind: "deny" });
    }
  });

  it.skipIf(!hasOpenSsl)(
    "proxies hosted HTTPS /control/v1/dashboard and /control/v1/dashboard/stream",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "ya-dash-hosted-"));
      cleanups.push(async () => {
        closeTestDiscoveryDatabases();
        await rm(root, { recursive: true, force: true });
      });
      const keyPath = join(root, "key.pem");
      const certPath = join(root, "cert.pem");
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          keyPath,
          "-out",
          certPath,
          "-days",
          "1",
          "-subj",
          "/CN=localhost",
          "-addext",
          "subjectAltName=DNS:localhost",
        ],
        { stdio: "ignore" },
      );
      const [key, cert] = await Promise.all([
        readFile(keyPath),
        readFile(certPath),
      ]);
      const originalCa = https.globalAgent.options.ca;
      https.globalAgent.options.ca = cert;
      cleanups.push(async () => {
        https.globalAgent.options.ca = originalCa;
      });

      let origin = "";
      const seenPaths: string[] = [];
      let resolveStreamClosed!: () => void;
      const streamClosed = new Promise<void>((resolve) => {
        resolveStreamClosed = resolve;
      });

      const server = https.createServer({ key, cert }, async (req, res) => {
        seenPaths.push(req.url ?? "");
        if (req.url?.startsWith("/control/v1/dashboard/stream")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `event: snapshot\ndata: ${JSON.stringify(makeSnapshot("1h"))}\n\n`,
          );
          req.on("close", () => resolveStreamClosed());
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        res.setHeader("content-type", "application/json");
        if (req.url === "/control/v1/info") {
          res.end(
            JSON.stringify({
              protocol: 1,
              routerId: "hosted-dash-router",
              inferenceOrigin: origin,
              capabilities: [
                "manual-bindings",
                "remote-pairing-v1",
                "pools-v1",
                "router-owned-pools-v1",
                "dashboard-telemetry-v1",
              ],
            }),
          );
          return;
        }
        if (req.url === "/control/v1/pair") {
          res.end(JSON.stringify({ state: "active" }));
          return;
        }
        if (req.url === "/control/v1/pair/status") {
          res.end(
            JSON.stringify({ state: "active", routerId: "hosted-dash-router" }),
          );
          return;
        }
        if (req.url === "/control/v1/dashboard") {
          res.end(JSON.stringify(makeSnapshot("1h")));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });

      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("No port");
      origin = `https://localhost:${addr.port}`;
      cleanups.push(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      );

      const metadata = createTestSessionMetadataService(root);
      await metadata.initialize();
      const router = new AgentAuthRouter(root, metadata);
      const started = await router.connectHosted(origin, "YA test", "Hosted");
      await router.pairingStatus(started.id);
      const app = new Hono().route("/api", createAgentAuthRouterRoutes(router));

      const dashRes = await app.request(
        `/api/agent-auth-router/connections/${started.id}/dashboard`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ range: "1h" }),
        },
      );
      expect(dashRes.status).toBe(200);
      const dashJson = await dashRes.json();
      expect(dashJson.telemetrySupported).toBe(true);
      expect(seenPaths).toContain("/control/v1/dashboard");

      const controller = new AbortController();
      const streamRes = await app.request(
        `/api/agent-auth-router/connections/${started.id}/dashboard/stream?range=1h`,
        { signal: controller.signal },
      );
      expect(streamRes.status).toBe(200);
      const reader = streamRes.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain(
        "event: snapshot",
      );
      controller.abort();
      await reader.cancel();
      await streamClosed;
      expect(seenPaths).toContain("/control/v1/dashboard/stream?range=1h");
    },
  );
});
