import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  SessionWaitStore,
  type SessionWaitStoreOptions,
} from "../../src/session-waits/index.js";
import {
  discoveryMigrationPrefix,
  migrateDiscoveryDatabase,
} from "../../src/storage/discovery-sqlite.js";
import {
  openSqliteOrThrow,
  type SqliteDatabase,
} from "../../src/storage/sqlite.js";

const start = Date.parse("2026-12-28T12:00:00Z");
const hour = 60 * 60 * 1000;
const day = 24 * hour;
const iso = (ms: number) => new Date(ms).toISOString();

let database: SqliteDatabase;
let now: number;
let changes: string[];
const stores: SessionWaitStore[] = [];
beforeEach(() => {
  database = openSqliteOrThrow(":memory:");
  migrateDiscoveryDatabase(database);
  now = start;
  changes = [];
});
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  database.close();
});

function open(options: SessionWaitStoreOptions = {}) {
  const store = new SessionWaitStore(database, {
    now: () => now,
    onChange: (id) => changes.push(id),
    probe: () => {
      throw new Error("Unexpected process probe");
    },
    hostname: () => "Build-Host",
    ...options,
  });
  stores.push(store);
  return store;
}
const job = { source: "agentctl", label: "g11 eval" };
const code = (value: string) => expect.objectContaining({ code: value });

it("adds the table to an existing database, and waits outlive the store", () => {
  const upgraded = openSqliteOrThrow(":memory:");
  migrateDiscoveryDatabase(upgraded, discoveryMigrationPrefix(51));
  migrateDiscoveryDatabase(upgraded);
  const old = new SessionWaitStore(upgraded);
  expect(old.pendingCounts(["s"])).toEqual(new Map());
  old.close();
  upgraded.close();

  const first = open();
  const wait = first.put("s", {
    ...job,
    waitId: "job:1",
    summary: "Scores for g11",
    expectedAt: "2026-12-28T15:00:00+01:00",
    resources: ["gpu0:24G"],
    liveness: { kind: "systemd-user-service", unit: "g11.service" },
    inspect: [{ label: "log", kind: "log", path: "/tmp/g11.log" }],
  });
  expect(wait).toMatchObject({
    status: "pending",
    createdAt: iso(start),
    expectedAt: "2026-12-28T14:00:00.000Z",
    expiresAt: iso(start + day),
    overdue: false,
  });
  first.close();
  expect(open().list("s").items).toEqual([wait]);
});

it("updates a pending id in place, keeping what a later call omits", () => {
  const store = open();
  store.put("s", { ...job, waitId: "job", summary: "First", resources: ["a"] });
  now += hour;
  const again = store.put("s", { ...job, waitId: "job", label: "Renamed" });
  expect(again).toMatchObject({
    label: "Renamed",
    summary: "First",
    resources: ["a"],
    createdAt: iso(start),
    updatedAt: iso(start + hour),
    expiresAt: iso(start + day),
  });
  expect(store.pendingCounts(["s"])).toEqual(new Map([["s", 1]]));
  // The same id in another session is other work.
  store.put("other", { ...job, waitId: "job" });
  store.resolve("s", "job", "failed", "out of memory");
  expect(() => store.put("s", { ...job, waitId: "job" })).toThrow(
    code("wait_already_resolved"),
  );
  expect(() => store.update("s", "job", { label: "x" })).toThrow(
    code("wait_already_resolved"),
  );
  expect(() => store.resolve("s", "job", "completed")).toThrow(
    code("wait_already_resolved"),
  );
  expect(() => store.update("s", "none", {})).toThrow(code("wait_not_found"));
  expect(store.list("s", { status: "resolved" }).items).toMatchObject([
    { status: "failed", outcome: "out of memory", resolvedAt: iso(now) },
  ]);
  expect(store.pendingCounts(["s", "other"])).toEqual(new Map([["other", 1]]));
});

it("holds 64 pending waits, where an upsert or a settled wait takes no slot", () => {
  const store = open();
  for (let i = 0; i < 64; i++) store.put("s", { ...job, waitId: `job-${i}` });
  expect(() => store.put("s", job)).toThrow(code("wait_limit_reached"));
  store.put("s", { ...job, waitId: "job-0", label: "Still fits" });
  store.put("other", job);
  store.resolve("s", "job-1", "cancelled");
  store.put("s", job);
  expect(() => store.put("s", job)).toThrow(code("wait_limit_reached"));
  // Expiry frees the slots without anyone listing the waits.
  now += day;
  store.put("s", job);
  expect(store.pendingCounts(["s"])).toEqual(new Map([["s", 1]]));
});

it("bounds expiry to 30 days from creation and refuses a past one", () => {
  const store = open();
  const far = iso(start + 90 * day);
  const cap = iso(start + 30 * day);
  expect(
    store.put("s", { ...job, waitId: "job", expiresAt: far }).expiresAt,
  ).toBe(cap);
  now += day;
  expect(store.update("s", "job", { expiresAt: far }).expiresAt).toBe(cap);
  for (const expiresAt of [iso(now), iso(now - 1)]) {
    expect(() => store.put("s", { ...job, expiresAt })).toThrow(RangeError);
    expect(() => store.update("s", "job", { expiresAt })).toThrow(RangeError);
  }
  expect(store.pendingCounts(["s"])).toEqual(new Map([["s", 1]]));
});

it.each<[string, (store: SessionWaitStore) => unknown]>([
  ["list", (store) => store.list("s")],
  ["pending", (store) => store.pending("s", 8)],
  ["count", (store) => store.pendingCounts(["unrelated", "s"])],
  ["revision", (store) => store.pendingRevision("s")],
  ["resolve by input", (store) => store.resolveByInput("s", ["job"], "r")],
])("expires a due wait on %s, once", (_name, read) => {
  const store = open();
  store.put("s", { ...job, waitId: "job", expectedAt: iso(start + hour) });
  now = start + 2 * hour;
  expect(store.pending("s", 8)).toMatchObject([{ overdue: true }]);
  changes = [];
  now = start + day;
  read(store);
  read(store);
  expect(changes).toEqual(["s"]);
  expect(store.list("s", { status: "all" }).items).toMatchObject([
    { status: "expired", resolvedAt: iso(start + day), overdue: false },
  ]);
});

it("orphans a dead local pid only when waits are listed", () => {
  const dead = new Set([10, 11, 12]);
  const probe = vi.fn((pid: number) => {
    if (pid === 13)
      throw Object.assign(new Error("not yours"), { code: "EPERM" });
    if (dead.has(pid))
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
  const store = open({ probe });
  const pid = (waitId: string, id: number, host?: string) =>
    store.put("s", {
      ...job,
      waitId,
      liveness: { kind: "pid", pid: id, host },
    });
  pid("dead", 10);
  pid("dead-named", 11, "build-host");
  pid("elsewhere", 12, "spot-7");
  pid("not-ours", 13);
  pid("alive", 14);
  store.put("s", {
    ...job,
    waitId: "unit",
    liveness: { kind: "systemd-user-service", unit: "x", pid: 10 },
  });
  expect(store.pendingCounts(["s"])).toEqual(new Map([["s", 6]]));
  expect(store.pending("s", 8)).toHaveLength(6);
  store.list("other");
  expect(probe).not.toHaveBeenCalled();

  changes = [];
  const { items } = store.list("s", { status: "all" });
  expect(
    items.filter((wait) => wait.status === "orphaned").map((w) => w.waitId),
  ).toEqual(expect.arrayContaining(["dead", "dead-named"]));
  expect(store.pendingCounts(["s"])).toEqual(new Map([["s", 4]]));
  expect(changes).toEqual(["s"]);
  expect(probe.mock.calls.map(([id]) => id).sort((a, b) => a - b)).toEqual([
    10, 11, 13, 14,
  ]);
});

it("probes this machine's processes by default", () => {
  const store = new SessionWaitStore(database);
  stores.push(store);
  // One past Linux's largest pid, and never assigned elsewhere.
  for (const pid of [process.pid, 2_147_483_647])
    store.put("s", {
      ...job,
      waitId: String(pid),
      liveness: { kind: "pid", pid },
    });
  expect(store.list("s").items.map((wait) => wait.waitId)).toEqual([
    String(process.pid),
  ]);
});

it("keeps the 100 latest settled waits and pages pending ones first", () => {
  const store = open();
  store.put("s", { ...job, waitId: "late", expectedAt: iso(start + 9 * hour) });
  store.put("s", { ...job, waitId: "soon", expectedAt: iso(start + 5 * hour) });
  store.put("s", {
    ...job,
    waitId: "undated",
    expiresAt: iso(start + 7 * hour),
  });
  for (let i = 0; i < 103; i++) {
    now += 1000;
    store.put("s", { ...job, waitId: `old-${i}` });
    store.resolve("s", `old-${i}`, "completed");
  }
  const settled = store.list("s", { status: "resolved", limit: 100 });
  expect(settled.nextCursor).toBeNull();
  expect(settled.items).toHaveLength(100);
  expect(settled.items[0]?.waitId).toBe("old-102");
  expect(settled.items.at(-1)?.waitId).toBe("old-3");
  // A pruned id is forgotten, so it can name new work.
  expect(store.put("s", { ...job, waitId: "old-0" }).status).toBe("pending");
  store.resolve("s", "old-0", "completed");

  const page = store.list("s", { status: "all", limit: 4 });
  expect(page.items.map((wait) => wait.waitId)).toEqual([
    "soon",
    "undated",
    "late",
    "old-0",
  ]);
  expect(page.nextCursor).toBe("4");
  expect(
    store.list("s", { status: "all", limit: 1, offset: 4 }).items[0]?.waitId,
  ).toBe("old-102");
});

it("completes only the pending waits an input names", () => {
  const store = open();
  for (const waitId of ["a", "b", "c"]) store.put("s", { ...job, waitId });
  store.put("other", { ...job, waitId: "a" });
  store.resolve("s", "b", "failed");
  changes = [];
  store.resolveByInput("s", ["a", "b", "missing"], "receipt-1");
  store.resolveByInput("s", ["a", "b", "missing"], "receipt-2");
  expect(changes).toEqual(["s"]);
  const byId = new Map(
    store.list("s", { status: "all" }).items.map((w) => [w.waitId, w]),
  );
  expect(byId.get("a")).toMatchObject({
    status: "completed",
    resolvedByInputId: "receipt-1",
  });
  expect(byId.get("b")).toMatchObject({ status: "failed" });
  expect(byId.get("b")?.resolvedByInputId).toBeUndefined();
  expect(store.pendingCounts(["s", "other"])).toEqual(
    new Map([
      ["other", 1],
      ["s", 1],
    ]),
  );
});

it("leaves another session's due waits to that session's own reads", () => {
  const store = open();
  for (const id of ["s", "other", "third"])
    store.put(id, { ...job, waitId: "job" });
  const stored = (id: string) =>
    database
      .prepare("SELECT status FROM session_waits WHERE session_id = ?")
      .get<{ status: string }>(id)?.status;
  now += day;
  changes = [];
  store.pendingCounts(["s"]);
  store.list("s");
  store.pending("s", 8);
  store.put("s", { ...job, waitId: "new" });
  store.update("s", "new", { label: "Renamed" });
  store.resolve("s", "new", "completed");
  store.resolveByInput("s", ["job"], "receipt");
  expect(new Set(changes)).toEqual(new Set(["s"]));
  expect([stored("other"), stored("third")]).toEqual(["pending", "pending"]);
  changes = [];
  expect(store.pendingCounts(["s", "other"])).toEqual(new Map());
  expect(changes).toEqual(["other"]);
  expect(stored("third")).toBe("pending");
});

it("returns the wait just settled among 100 settled in the same millisecond", () => {
  const store = open();
  for (let i = 0; i < 100; i++) {
    store.put("s", { ...job, waitId: `a-${i}` });
    store.resolve("s", `a-${i}`, "completed");
  }
  // Last by id, which is how equal times are otherwise ordered.
  for (const waitId of ["z-1", "z-2"]) {
    store.put("s", { ...job, waitId });
    expect(store.resolve("s", waitId, "failed", "late")).toMatchObject({
      waitId,
      status: "failed",
      outcome: "late",
    });
  }
  expect(
    store.list("s", { status: "resolved", limit: 100 }).items,
  ).toHaveLength(100);
});

it("ends a page early rather than outgrow the launch transport", () => {
  const store = open();
  const wide = "界";
  const waitIds = Array.from({ length: 64 }, (_, i) => `job-${100 + i}`);
  for (const waitId of waitIds)
    store.put("s", {
      ...job,
      waitId,
      label: wide.repeat(120),
      summary: wide.repeat(500),
      resources: Array(16).fill(wide.repeat(64)),
      inspect: Array(8).fill({
        label: wide.repeat(64),
        kind: "file",
        path: wide.repeat(512),
      }),
    });
  const seen: string[] = [];
  let pages = 0;
  let cursor: string | null = "0";
  while (cursor !== null) {
    const page = store.list("s", { limit: 100, offset: Number(cursor) });
    expect(page.items.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1_100_000);
    seen.push(...page.items.map((wait) => wait.waitId));
    expect(page.nextCursor).toBe(
      seen.length < waitIds.length ? String(seen.length) : null,
    );
    cursor = page.nextCursor;
    pages++;
  }
  expect(seen).toEqual(waitIds);
  expect(pages).toBeGreaterThan(1);
});

it("revises on every pending edit, also within one millisecond", () => {
  const store = open();
  const seen = new Set<string>();
  const revised = () => {
    const revision = store.pendingRevision("s");
    expect(store.pendingRevision("s")).toBe(revision);
    expect(seen).not.toContain(revision);
    seen.add(revision);
  };
  revised();
  for (const waitId of ["a", "b"]) {
    store.put("s", { ...job, waitId, expectedAt: iso(start + hour) });
    revised();
  }
  for (const waitId of ["a", "b", "a"]) {
    store.update("s", waitId, { resources: ["gpu0"] });
    revised();
  }
  now += 2 * hour;
  revised();
  store.resolve("s", "a", "completed");
  revised();
  store.put("other", job);
  expect(seen).toContain(store.pendingRevision("s"));
});

it("keeps a session alive only while a wait that asks to is pending", () => {
  const dead = Object.assign(new Error("gone"), { code: "ESRCH" });
  let running = true;
  const store = open({
    probe: () => {
      if (!running) throw dead;
    },
  });
  store.put("s", { ...job, waitId: "plain" });
  expect(store.keepsAlive("s")).toBe(false);

  const held = store.update("s", "plain", { keepAlive: true });
  expect(held.keepAlive).toBe(true);
  // An update that leaves it out keeps it; false releases it.
  store.update("s", "plain", { summary: "Still held" });
  expect(store.keepsAlive("s")).toBe(true);
  expect(store.keepsAlive("other")).toBe(false);
  store.update("s", "plain", { keepAlive: false });
  expect(store.keepsAlive("s")).toBe(false);

  store.put("s", { ...job, waitId: "timed", keepAlive: true });
  now += day;
  expect(store.keepsAlive("s")).toBe(false);

  store.put("s", {
    ...job,
    waitId: "process",
    keepAlive: true,
    liveness: { kind: "pid", pid: 42 },
  });
  expect(store.keepsAlive("s")).toBe(true);
  running = false;
  expect(store.keepsAlive("s")).toBe(false);
});
