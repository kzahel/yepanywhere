import { once } from "node:events";
import * as http from "node:http";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as dependencyStatus from "../../src/dev-reload-dependencies.js";
import * as wrapper from "../../src/dev-wrapper-client.js";
import {
  startMaintenanceServer,
  updateConnectionStats,
} from "../../src/maintenance/server.js";

describe("Maintenance Server", () => {
  let port = 0;
  let server: ReturnType<typeof startMaintenanceServer> | undefined;

  beforeAll(async () => {
    server = startMaintenanceServer({
      port: 0,
      mainServerPort: 3400,
      getDiagnostics: () => ({ caches: { fixture: { retainedBytes: 42 } } }),
    });
    await once(server.server, "listening");
    const address = server.server.address();
    if (!address || typeof address === "string") {
      throw new Error("Maintenance test server did not expose a TCP port");
    }
    port = address.port;
  });

  afterAll(async () => {
    const activeServer = server;
    if (!activeServer) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      activeServer.server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  });

  const fetch = async (
    path: string,
    options?: RequestInit,
  ): Promise<Response> => {
    return globalThis.fetch(`http://localhost:${port}${path}`, options);
  };

  const requestWithHost = async (
    path: string,
    host: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "localhost",
          port,
          path,
          method: "GET",
          headers: { ...headers, Host: host },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });

  describe("POST /reload", () => {
    afterEach(() => vi.restoreAllMocks());

    it("returns the wrapper refusal and keeps serving", async () => {
      const failure = {
        ok: false as const,
        code: "backend-preflight-failed",
        error: 'Cannot resolve "sdk/unstable"',
        hint: "Fix the backend source and reload.",
      };
      vi.spyOn(wrapper, "requestDevWrapperReload").mockRejectedValueOnce(
        new wrapper.DevReloadRejected(failure),
      );

      const res = await fetch("/reload", { method: "POST" });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual(failure);
      expect((await fetch("/health")).status).toBe(200);
    });

    it("checks installed dependencies before contacting the wrapper", async () => {
      vi.spyOn(
        dependencyStatus,
        "getDevDependencyDriftAsync",
      ).mockResolvedValue({
        issues: [
          { kind: "missing-lockfile", path: "node_modules/.pnpm/lock.yaml" },
        ],
        error: "Development dependencies are stale or missing.",
        hint: "Run pnpm setup:core, then reload.",
      });
      const request = vi.spyOn(wrapper, "requestDevWrapperReload");

      const res = await fetch("/reload", { method: "POST" });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        ok: false,
        code: "stale-dependencies",
        hint: "Run pnpm setup:core, then reload.",
      });
      expect(request).not.toHaveBeenCalled();
    });
  });

  describe("GET /health", () => {
    it("returns ok status", async () => {
      const res = await fetch("/health");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe("ok");
      expect(body.timestamp).toBeDefined();
    });
  });

  describe("GET /status", () => {
    it("returns server status", async () => {
      updateConnectionStats({ activeHttpConnections: 5 });

      const res = await fetch("/status");
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(body.uptime).toBeDefined();
      expect(body.memory).toBeDefined();
      expect(body.memory.rss).toBeDefined();
      expect(body.memory.raw.arrayBuffers).toEqual(expect.any(Number));
      expect(body.memory.v8.heapSizeLimitBytes).toBeGreaterThan(0);
      expect(body.memory.v8.heapSpaces.old_space.usedBytes).toEqual(
        expect.any(Number),
      );
      expect(body.diagnostics.caches.fixture.retainedBytes).toBe(42);
      expect(body.connections.activeHttpConnections).toBe(5);
      expect(body.mainServerPort).toBe(3400);
    });
  });

  describe("GET /log/level", () => {
    it("returns current log levels", async () => {
      const res = await fetch("/log/level");
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(body.console).toBeDefined();
      expect(body.file).toBeDefined();
      expect(body.availableLevels).toContain("debug");
      expect(body.availableLevels).toContain("info");
    });
  });

  describe("PUT /log/level", () => {
    it("accepts valid level and returns response", async () => {
      const res = await fetch("/log/level", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ console: "warn" }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();

      // Verify response structure
      expect(body.console).toBeDefined();
      expect(body.file).toBeDefined();
      expect(body.previous).toBeDefined();
      expect(body.message).toBe("Log levels updated");
    });

    it("rejects invalid level", async () => {
      const res = await fetch("/log/level", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ console: "invalid" }),
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain("Invalid");
    });

    it("rejects empty body", async () => {
      const res = await fetch("/log/level", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
    });
  });

  describe("GET /proxy/debug", () => {
    it("returns proxy debug status", async () => {
      const res = await fetch("/proxy/debug");
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(typeof body.enabled).toBe("boolean");
    });
  });

  describe("PUT /proxy/debug", () => {
    it("toggles proxy debug", async () => {
      const res = await fetch("/proxy/debug", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(body.enabled).toBe(true);
    });

    it("rejects invalid body", async () => {
      const res = await fetch("/proxy/debug", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: "yes" }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe("GET /inspector", () => {
    it("returns inspector status", async () => {
      const res = await fetch("/inspector");
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(typeof body.enabled).toBe("boolean");
    });
  });

  describe("Cross-origin security", () => {
    it("rejects cross-origin requests", async () => {
      const res = await fetch("/health", {
        headers: { Origin: "http://evil.com" },
      });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toBe("Forbidden");
    });

    it("allows same-origin requests", async () => {
      const res = await fetch("/health", {
        headers: { Origin: `http://localhost:${port}` },
      });
      expect(res.status).toBe(200);
    });

    it("allows requests without Origin header", async () => {
      // Default fetch doesn't send Origin for same-origin
      const res = await fetch("/health");
      expect(res.status).toBe(200);
    });

    it("rejects non-loopback Host without relying on Origin", async () => {
      const res = await requestWithHost("/health", `example.com:${port}`);
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body).error).toBe("Forbidden");
    });

    it("rejects same-origin-looking Origin when Host is not loopback", async () => {
      const res = await requestWithHost("/health", `example.com:${port}`, {
        Origin: `http://example.com:${port}`,
        "Sec-Fetch-Site": "same-origin",
      });
      expect(res.status).toBe(403);
    });

    it("rejects OPTIONS preflight", async () => {
      const res = await fetch("/health", { method: "OPTIONS" });
      expect(res.status).toBe(403);
    });
  });

  describe("404 handling", () => {
    it("returns 404 with available endpoints", async () => {
      const res = await fetch("/nonexistent");
      expect(res.status).toBe(404);
      const body = await res.json();

      expect(body.error).toBe("Not found");
      expect(body.availableEndpoints).toContain("GET  /health");
    });
  });
});
