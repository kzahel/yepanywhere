import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SUPERUSER } from "../../src/auth/principal.js";
import type { CoreApiSources } from "../../src/core-api/service.js";
import { startSessionWaits } from "../../src/core-api/session-wait-runtime.js";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import { migrateDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";
import { Supervisor } from "../../src/supervisor/Supervisor.js";
import { createControllableIterator } from "../process.test-support.js";
import { controlledProvider } from "../support/scripted-provider.js";

const grace = 60_000;
const recheck = 60_000;
const day = 24 * 60 * 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Two idle sessions, one with an ordinary wait and one held for three days. */
async function fixture() {
  const database = openSqliteOrThrow(":memory:");
  migrateDiscoveryDatabase(database);
  const lifetime = new AbortController();
  const live = new Set<string>();
  const supervisor = new Supervisor({
    provider: controlledProvider({
      startSession: async (options) => {
        const id = options.resumeSessionId!;
        live.add(id);
        const native = createControllableIterator();
        native.push({ type: "system", subtype: "init", session_id: id });
        native.push({ type: "result", session_id: id });
        return {
          queue: new MessageQueue(),
          iterator: native.iterator,
          abort: async () => {
            live.delete(id);
            native.finish();
          },
        };
      },
    }),
    idleTimeoutMs: grace,
  });
  const sources = {} as CoreApiSources;
  startSessionWaits({
    database,
    sources,
    lifetime: lifetime.signal,
    supervisor,
  });
  cleanups.push(async () => {
    lifetime.abort();
    await Promise.allSettled(
      supervisor.getAllProcesses().map((process) => process.abort()),
    );
    database.close();
  });
  const register = (sessionId: string, body: object) =>
    sources.sessionWaits!.handle("createWait", {
      caller: SUPERUSER,
      managementEnabled: () => true,
      sessionId,
      body: { source: "schedule", label: "Weekday run", ...body },
      readSession: async () => ({ id: sessionId }),
    });
  for (const id of ["held", "plain"]) {
    const process = await supervisor.reactivateSession("/tmp/test", id);
    await vi.advanceTimersByTimeAsync(1);
    expect(process.state.type).toBe("idle");
  }
  await register("plain", { requestId: "plain-request" });
  await register("held", {
    requestId: "held-request",
    keepAlive: true,
    expiresAt: new Date(Date.now() + 3 * day).toISOString(),
  });

  return { database, lifetime, live, supervisor };
}

it("holds an idle session past its grace until its keepAlive wait ends", async () => {
  const { live } = await fixture();
  await vi.advanceTimersByTimeAsync(grace);
  expect([...live]).toEqual(["held"]);
  await vi.advanceTimersByTimeAsync(3 * day - 2 * grace);
  expect([...live]).toEqual(["held"]);
  await vi.advanceTimersByTimeAsync(grace + recheck);
  expect([...live]).toEqual([]);
}, 30_000);

it("keeps the hold while the server shuts down around it", async () => {
  const { lifetime, live } = await fixture();
  await vi.advanceTimersByTimeAsync(grace);
  lifetime.abort();
  await vi.advanceTimersByTimeAsync(3 * recheck);
  expect([...live]).toEqual(["held"]);
});

it("holds only what was held when the waits cannot be read", async () => {
  const { database, live, supervisor } = await fixture();
  await vi.advanceTimersByTimeAsync(grace / 2);
  // Asked once while readable, then never again readable.
  supervisor.getProcessForSession("held")!.viewerLifecycle.reapEligibleSince();
  database.exec("DROP TABLE session_waits");
  await vi.advanceTimersByTimeAsync(grace + recheck);
  expect([...live]).toEqual(["held"]);
});

it("spares a held session when a launch needs memory", async () => {
  const { supervisor } = await fixture();
  await vi.advanceTimersByTimeAsync(1000);
  const reclaimable = (id: string) =>
    supervisor.getProcessForSession(id)!.viewerLifecycle.reapEligibleSince();
  expect(reclaimable("plain")).not.toBeNull();
  expect(reclaimable("held")).toBeNull();
});
