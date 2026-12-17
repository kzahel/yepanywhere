import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { AgentAuthRouterStatus } from "@yep-anywhere/shared";
import { createAgentAuthRouterRoutes } from "../src/routes/agent-auth-router.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentAuthRouter,
  routerSelectionFromBinding,
} from "../src/services/AgentAuthRouter.js";
import { routerFixtureFor } from "./utils/agent-auth-router-fixture.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "./utils/session-metadata-database.js";

const cleanups: (() => Promise<void>)[] = [];
const localFixture = routerFixtureFor(cleanups);
const hasOpenSsl =
  spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  closeTestDiscoveryDatabases();
});

function routerHttp(router: AgentAuthRouter) {
  const app = new Hono().route("/api", createAgentAuthRouterRoutes(router));
  const request = (path: string, method = "GET", body?: object) =>
    app.request(`/api/agent-auth-router/connections${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const json = async <T = unknown>(
    path: string,
    method?: string,
    body?: object,
  ): Promise<T> => {
    const response = await request(path, method, body);
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  };
  return { app, request, json };
}

async function tlsFixture() {
  const root = await mkdtemp(join(tmpdir(), "ya-router-multi-"));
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

  const metadata = createTestSessionMetadataService(root);
  await metadata.initialize();
  const router = new AgentAuthRouter(root, metadata);

  async function hosted(id: string, startApproved = true) {
    const requests: { path: string; body: Record<string, unknown> }[] = [];
    const cancelled: unknown[] = [];
    const blocked = new Map<string, Promise<boolean>>();
    const state = { approved: startApproved, revoked: false, dropped: false };
    let origin = "";
    const account = {
      id: "account",
      displayName: id,
      provider: "codex",
      enabled: true,
      renewal: "manual",
    };
    const server = https.createServer({ key, cert }, async (req, res) => {
      const path = req.url!.replace("/control", "");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      requests.push({ path, body });
      if ((await blocked.get(path)) === false) {
        req.socket.destroy();
        return;
      }
      const reply = (code: number, data: object) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (path === "/v1/info")
        return reply(200, {
          protocol: 1,
          routerId: id,
          inferenceOrigin: origin,
          capabilities: [
            "manual-bindings",
            "remote-pairing-v1",
            "pools-v1",
            ...(id === "second" ? ["service-tiers-v1"] : []),
          ],
        });
      if (path === "/v1/pair") {
        state.dropped = false;
        return reply(
          200,
          state.approved
            ? { state: "active" }
            : {
                state: "pending",
                userCode: "ABCD-EFGH",
                verificationUri: `${origin}/#pair`,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
                interval: 5,
              },
        );
      }
      if (state.revoked || state.dropped) return reply(401, {});
      if (!state.approved) return reply(403, { code: "pairing_pending" });
      if (path === "/v1/pair/status")
        return reply(200, { state: "active", routerId: id });
      if (path === "/v1/disconnect") state.revoked = true;
      if (path === "/v1/bindings/cancel") cancelled.push(body.id);
      if (path === "/v1/pools/prepare")
        return reply(200, { accountId: account.id, policy: "manual" });
      return reply(200, {
        accounts: [account],
        pools: [],
        models: [{ id: "fixture-model", name: id }],
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "localhost", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected a TLS port");
    origin = `https://localhost:${address.port}`;
    // Close the connector first, while its HTTPS peers are still alive.
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
      () => router.close(),
    );
    return {
      origin,
      account,
      requests,
      cancelled,
      blocked,
      state,
      count: (path: string) => requests.filter((r) => r.path === path).length,
    };
  }

  return { root, metadata, router, hosted };
}

describe.skipIf(process.platform === "win32")(
  "local multi-router state",
  () => {
    it("reads a v1 connection and preserves allocations, including pins from an older pairing", async () => {
      const f = await localFixture();
      const dir = join(f.root, "agent-auth-router");
      await mkdir(dir, { mode: 0o700 });
      const file = join(dir, "private.json");
      const connection = {
        id: "v1-connection",
        routerId: "fixture-router",
        socketPath: f.socketPath,
        token: "aar_ctl_fixture",
        state: "connected",
      };
      const allocation = {
        id: "v1-binding",
        connectionId: connection.id,
        accountId: "account",
        provider: "codex",
        model: "fixture-model",
        thinking: "default",
        token: "aar_fixture",
      };
      const oldAllocation = {
        ...allocation,
        id: "older-pin",
        connectionId: "old-connection",
      };
      const allocations = {
        [allocation.id]: allocation,
        [oldAllocation.id]: oldAllocation,
      };
      await writeFile(
        file,
        JSON.stringify({ version: 1, connection, allocations }),
        { mode: 0o600 },
      );
      await f.metadata.updateMetadata("v1-session", {
        routerBinding: {
          id: allocation.id,
          routerId: connection.routerId,
          accountId: allocation.accountId,
          provider: "codex",
        },
      });
      const router = new AgentAuthRouter(f.root, f.metadata);
      expect(router.summaries()).toMatchObject({
        routers: [{ id: connection.id, isDefault: true }],
        defaultRouterId: connection.routerId,
      });
      await expect(
        router.launch("v1-session", "codex", "fixture-model"),
      ).resolves.toMatchObject({
        bindingId: allocation.id,
        token: allocation.token,
      });
      await router.renameConnection(connection.routerId, "Imported");
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
        version: 2,
        connections: [{ ...connection, label: "Imported" }],
        defaultRouterId: connection.routerId,
        allocations,
      });
    });

    it("pairs separate local sockets and retains their identities on explicit retry", async () => {
      const first = await localFixture();
      const second = await localFixture();
      second.identity();
      const alias = await localFixture();
      const router = first.connector;
      const a = await router.connect(first.socketPath, { label: "First" });
      const b = await router.connect(second.socketPath);
      expect(router.summaries().routers.map((c) => c.id)).toEqual([a.id, b.id]);
      await expect(router.connect(alias.socketPath)).rejects.toMatchObject({
        status: 409,
      });
      await expect(router.connect(second.socketPath)).rejects.toMatchObject({
        status: 409,
      });
      await expect(
        router.connect(first.socketPath, { connectionId: b.id }),
      ).rejects.toMatchObject({ status: 409 });
      expect(
        await routerHttp(router).json("/local", "POST", {
          connectionId: b.id,
        }),
      ).toMatchObject({ id: b.id, routerId: "replacement" });
      expect(alias.requests.every((r) => r.path === "/v1/info")).toBe(true);
    });
  },
);

describe.skipIf(!hasOpenSsl)("multiple hosted connections", () => {
  it.skipIf(process.platform === "win32")(
    "pairs local and multiple HTTPS routers with durable labels and a promoted default",
    async () => {
      const { root, router, hosted } = await tlsFixture();
      const local = await localFixture();
      const first = await hosted("first");
      const second = await hosted("second");
      const alias = await hosted("first");
      const http = routerHttp(router);
      const a = await http.json<AgentAuthRouterStatus>("/local", "POST", {
        socketPath: local.socketPath,
      });
      const [b, c] = await Promise.all([
        http.json<AgentAuthRouterStatus>("/hosted", "POST", {
          url: first.origin,
          name: "YA pairing",
          label: "  Pe\u0000rsonal  ",
        }),
        http.json<AgentAuthRouterStatus>("/hosted", "POST", {
          url: second.origin,
        }),
      ]);
      expect(a).toMatchObject({ label: "Local router", isDefault: true });
      expect(b).toMatchObject({
        label: "Personal",
        nickname: "Personal",
        pairingName: "YA pairing",
      });
      expect(c.label).toBe(new URL(second.origin).host);
      expect(router.summaries().routers).toHaveLength(3);
      await expect(router.connectHosted(first.origin)).rejects.toMatchObject({
        status: 409,
      });
      await expect(router.connectHosted(alias.origin)).rejects.toMatchObject({
        status: 409,
      });
      expect(alias.count("/v1/pair")).toBe(0);
      expect(
        await http.json(`/${c.id}`, "PATCH", {
          label: "Work",
          isDefault: true,
        }),
      ).toMatchObject({ routerId: "second", label: "Work", isDefault: true });
      expect(await http.json("")).toMatchObject({
        defaultRouterId: "second",
        routers: expect.arrayContaining([
          expect.objectContaining({ id: a.id }),
          expect.objectContaining({ id: b.id }),
          expect.objectContaining({ id: c.id, isDefault: true }),
        ]),
      });
      const legacy = await http.app.request("/api/agent-auth-router");
      expect(await legacy.json()).toMatchObject({ id: c.id, label: "Work" });
      for (const body of [
        {},
        { label: "x".repeat(201) },
        { label: null, isDefault: false },
      ])
        expect((await http.request(`/${c.id}`, "PATCH", body)).status).toBe(
          400,
        );
      expect(
        await http.json(`/${c.id}`, "PATCH", { label: null }),
      ).toMatchObject({
        label: new URL(second.origin).host,
      });
      await http.json(`/${b.id}/overview`, "POST", { model: "fixture-model" });
      const refreshed = await http.json(`/${b.id}/overview/refresh`, "POST", {
        accountId: "account",
      });
      expect(refreshed).toMatchObject({ accounts: [first.account] });
      expect(first.requests).toEqual(
        expect.arrayContaining([
          { path: "/v1/overview", body: { model: "fixture-model" } },
          { path: "/v1/overview/refresh", body: { accountId: "account" } },
        ]),
      );
      expect(second.count("/v1/overview")).toBe(0);
      expect(second.count("/v1/overview/refresh")).toBe(0);
      const pool = {
        id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        revision: 1,
        name: "Team",
        provider: "codex",
        policy: "manual",
        accountIds: ["account"],
      };
      await http.json(`/${b.id}/pools/save`, "POST", pool);
      await http.json(`/${b.id}/pools/remove`, "POST", {
        id: pool.id,
        revision: pool.revision,
      });
      expect(first.count("/v1/pools/save")).toBe(1);
      expect(first.count("/v1/pools/remove")).toBe(1);
      expect(second.count("/v1/pools/save")).toBe(0);
      await expect(
        router.renameConnection("first", "x".repeat(90)),
      ).resolves.toMatchObject({ label: "x".repeat(80) });
      const cleared = await router.renameConnection(b.id!, " \u0000 ");
      expect(cleared.label).toBe(new URL(first.origin).host);
      expect(cleared).not.toHaveProperty("nickname");
      await router.renameConnection(a.id!, "Office");
      await expect(router.renameConnection(a.id!, null)).resolves.toMatchObject(
        { label: "Local router" },
      );
      await expect(router.accounts()).resolves.toMatchObject({
        accounts: [second.account],
      });
      expect(await router.supportsServiceTierSelection()).toBe(true);
      expect(await router.supportsServiceTierSelection("first")).toBe(false);
      first.blocked.set("/v1/selection", Promise.resolve(false));
      first.blocked.set("/v1/accounts", Promise.resolve(false));
      const [selection, recovery] = await Promise.all([
        http.json("/selection", "POST", { provider: "codex" }),
        http.json("/recovery"),
      ]);
      expect(selection).toMatchObject({
        defaultRouterId: "second",
        routers: expect.arrayContaining([
          expect.objectContaining({
            routerId: "first",
            overview: null,
            error: expect.objectContaining({ code: "unavailable" }),
          }),
          expect.objectContaining({
            routerId: "second",
            overview: expect.objectContaining({ accounts: [second.account] }),
          }),
        ]),
      });
      expect(recovery).toMatchObject({
        routers: expect.arrayContaining([
          expect.objectContaining({ routerId: "first", reachable: false }),
          expect.objectContaining({ routerId: "second", reachable: true }),
        ]),
      });
      await router.close();
      const restarted = new AgentAuthRouter(root);
      cleanups.push(() => restarted.close());
      expect(restarted.summaries().defaultRouterId).toBe("second");
      await restarted.disconnect();
      expect(restarted.summary().id).toBe(a.id);
      await routerHttp(restarted).json(`/${a.id}/disconnect`, "POST");
      expect(restarted.summary().id).toBe(b.id);
      await restarted.disconnect("first");
      expect(restarted.summaries()).toMatchObject({
        defaultRouterId: null,
        routers: [],
      });
    },
  );

  it("polls each pending pairing until it connects, is dropped, or the service closes", async () => {
    const { root, router, hosted } = await tlsFixture();
    const first = await hosted("first", false);
    const second = await hosted("second", false);
    const a = await router.connectHosted(first.origin);
    const b = await router.connectHosted(second.origin);
    await expect(router.setDefaultRouter(b.id!)).rejects.toMatchObject({
      status: 409,
    });
    await router.close();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const restarted = new AgentAuthRouter(root);
    cleanups.push(() => restarted.close());
    first.state.approved = true;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => {
      expect(restarted.summary(a.id).state).toBe("connected");
      expect(second.count("/v1/pair/status")).toBe(1);
    });
    const pendingRetry = await restarted.connectHosted(second.origin);
    expect(pendingRetry.id).toBe(b.id);
    vi.setSystemTime(Date.now() + 60_001);
    const http = routerHttp(restarted);
    expect(await http.json(`/${b.id}/pairing`)).toMatchObject({
      pairingExpired: true,
    });
    second.state.dropped = true;
    const retry = await restarted.connectHosted(
      second.origin,
      undefined,
      "Retried",
    );
    expect(retry.id).not.toBe(b.id);
    expect(retry.label).toBe("Retried");
    expect(await http.json(`/${retry.id}/cancel`, "POST")).toMatchObject({
      state: "revocation-pending",
    });
    second.state.approved = true;
    await restarted.pairingStatus(retry.id);
    expect(second.state.revoked).toBe(true);
    expect(restarted.summaries().routers).toHaveLength(1);
    const reads = first.requests.length + second.requests.length;
    await restarted.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.requests.length + second.requests.length).toBe(reads);
  });

  it("coalesces selection and isolates a blocked connection from healthy selection, recovery and writes", async () => {
    const { router, hosted } = await tlsFixture();
    const first = await hosted("first");
    const second = await hosted("second");
    await router.connectHosted(first.origin);
    await router.connectHosted(second.origin);
    const blocked = Promise.withResolvers<boolean>();
    first.blocked.set("/v1/selection", blocked.promise);
    const selection = router.selectionAll("codex");
    const duplicate = router.selectionAll("codex");
    const recovery = router.recoveryAll();
    try {
      await vi.waitFor(() => {
        expect(first.count("/v1/selection")).toBe(1);
        expect(second.count("/v1/selection")).toBe(1);
        expect(second.count("/v1/accounts")).toBe(1);
        expect(first.count("/v1/accounts")).toBe(0);
      });
      await expect(
        router.renameConnection("second", "Healthy"),
      ).resolves.toMatchObject({ label: "Healthy" });
      first.blocked.set("/v1/info", Promise.resolve(false));
    } finally {
      blocked.resolve(false);
    }
    const [selected, repeated, recovered] = await Promise.all([
      selection,
      duplicate,
      recovery,
    ]);
    expect(repeated).toEqual(selected);
    expect(selected.routers).toMatchObject([
      { routerId: "first", overview: null, error: { code: "unavailable" } },
      { routerId: "second", overview: { accounts: [second.account] } },
    ]);
    expect(recovered.routers).toMatchObject([
      { routerId: "first", reachable: false, issue: { code: "unavailable" } },
      { routerId: "second", reachable: true, accounts: [second.account] },
    ]);
  });

  it("resumes by allocation, inherits the source router, and retires a switched pin on its original router", async () => {
    const { root, metadata, router, hosted } = await tlsFixture();
    const first = await hosted("first");
    const second = await hosted("second");
    const a = await router.connectHosted(first.origin);
    await router.connectHosted(second.origin, undefined, "Work");
    const blocked = Promise.withResolvers<boolean>();
    first.blocked.set("/v1/pools/prepare", blocked.promise);
    const launchOnFirst = router.launch(
      "a",
      "codex",
      "fixture-model",
      "account",
      "pool",
      "manual",
    );
    try {
      await vi.waitFor(() => expect(first.count("/v1/pools/prepare")).toBe(1));
      await expect(
        router.launch(
          "b",
          "codex",
          "fixture-model",
          "account",
          undefined,
          undefined,
          {
            routerId: "second",
          },
        ),
      ).resolves.toMatchObject({ baseUrl: `${second.origin}/codex` });
    } finally {
      blocked.resolve(true);
    }
    const old = await launchOnFirst;
    expect(old?.baseUrl).toBe(`${first.origin}/codex`);
    await router.setDefaultRouter("second");
    await router.renameConnection("first", "Home");
    await router.close();
    const restarted = new AgentAuthRouter(root, metadata);
    cleanups.push(() => restarted.close());
    const [firstResume, secondResume] = await Promise.all([
      restarted.launch(
        "a",
        "codex",
        "fixture-model",
        undefined,
        undefined,
        undefined,
        { routerId: "second" },
      ),
      restarted.launch("b", "codex", "fixture-model"),
    ]);
    expect(firstResume).toEqual(old);
    expect(secondResume?.baseUrl).toBe(`${second.origin}/codex`);
    expect(metadata.getMetadata("a")?.routerBinding?.routerLabel).toBe("Home");
    expect(metadata.getMetadata("b")?.routerBinding?.routerLabel).toBe("Work");
    await restarted.inheritBinding("a", "copy");
    const copy = metadata.getMetadata("copy")!.routerBinding!;
    expect(routerSelectionFromBinding(copy)).toEqual({
      routerId: "first",
      routerPoolId: "pool",
      routerPolicy: "manual",
      routerAccountId: "account",
    });
    await expect(
      restarted.launch("copy", "codex", "fixture-model"),
    ).resolves.toMatchObject({
      bindingId: copy.id,
      baseUrl: `${first.origin}/codex`,
    });
    const switched = await restarted.switchBinding(
      "a",
      { routerId: "second", poolId: "pool", accountId: "account" },
      { provider: "codex", models: ["fixture-model"] },
      async () => {
        expect(first.cancelled).toEqual([]);
        expect(metadata.getMetadata("a")?.routerBinding?.routerId).toBe(
          "second",
        );
      },
    );
    expect(switched.routerBinding).toMatchObject({
      routerId: "second",
      routerLabel: "Work",
    });
    expect(first.cancelled).toEqual([old?.bindingId]);
    expect(second.cancelled).toEqual([]);
    await restarted.disconnect(a.id);
    const replacement = await hosted("first");
    const repaired = await restarted.connectHosted(replacement.origin);
    expect(repaired.id).not.toBe(a.id);
    await expect(
      restarted.launch("copy", "codex", "fixture-model"),
    ).rejects.toThrow("lost its router binding");
    expect(replacement.count("/v1/pools/prepare")).toBe(0);
    const persisted = JSON.parse(
      await readFile(join(root, "agent-auth-router", "private.json"), "utf8"),
    );
    expect(persisted.allocations[copy.id].connectionId).toBe(a.id);
  });
});
