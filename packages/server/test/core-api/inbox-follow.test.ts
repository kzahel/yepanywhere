import { afterEach, expect, it, vi } from "vitest";
import { SUPERUSER } from "../../src/auth/principal.js";
import { CoreApi } from "../../src/core-api/service.js";
import { createInboxSnapshotReader } from "../../src/services/inbox-snapshot.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { EventBus } from "../../src/watcher/EventBus.js";

afterEach(() => {
  vi.useRealTimers();
});

function fixture() {
  const bus = new EventBus();
  const lifetime = new AbortController();
  const scanner = new ProjectScanner();
  vi.spyOn(scanner, "listProjects").mockResolvedValue([]);
  const inbox = createInboxSnapshotReader({
    eventBus: bus,
    signal: lifetime.signal,
    scanner,
    readerFactory: () => {
      throw new Error("No provider reads");
    },
  });
  const core = new CoreApi("A", {
    inbox,
    projects: async () => ({ items: [] }),
    sessions: async () => ({ items: [] }),
    providers: async () => [],
    relayUsername: () => "configured-host",
  });
  const follow = (
    query?: { cursor?: string; waitMs?: string },
    signal?: AbortSignal,
  ) => core.read("followInbox", SUPERUSER, { query, signal });
  return { bus, lifetime, follow, scanner };
}

it("bounds idle waits, ignores unrelated bus events, and never builds a snapshot on timeout", async () => {
  vi.useFakeTimers();
  const { bus, follow, scanner, lifetime } = fixture();
  const start = bus.subscriberCount;
  for (const [waitMs, duration, revision] of [
    ["0", 1000, 1],
    ["15000", 7000, 2],
    [undefined, 6000, 3],
  ] as const) {
    const response = follow({ cursor: "9999999999999", waitMs });
    expect(bus.subscriberCount).toBe(start + 1);
    bus.emit({
      type: "source-change",
      target: "backend",
      files: [],
      timestamp: new Date().toISOString(),
    });
    vi.advanceTimersByTime(duration - 1);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(await response).toEqual({ revision, changed: false });
    bus.emit({ type: "session-seen", sessionId: "s", timestamp: "" });
    expect(bus.subscriberCount).toBe(start);
    expect(vi.getTimerCount()).toBe(0);
  }
  expect(scanner.listProjects).not.toHaveBeenCalled();
  lifetime.abort();
  expect(bus.subscriberCount).toBe(0);
});

it("wakes cursorless waits, catches up old cursors immediately, and cleans up cancellations", async () => {
  vi.useFakeTimers();
  const { bus, follow, lifetime } = fixture();
  const request = new AbortController();
  const pending = follow();
  const cancelled = follow({ cursor: "1" }, request.signal);
  expect(vi.getTimerCount()).toBe(2);
  request.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  expect(vi.getTimerCount()).toBe(1);
  bus.emit({ type: "session-seen", sessionId: "s", timestamp: "" });
  expect(vi.getTimerCount()).toBe(0);
  const changed = {
    revision: 2,
    changed: true,
    inbox: { revision: 2, host: { id: "A", relayUsername: "configured-host" } },
  };
  expect(await pending).toMatchObject(changed);
  expect(await follow({ cursor: "0" })).toMatchObject(changed);
  expect(vi.getTimerCount()).toBe(0);
  for (const cursor of ["-1", "0.1", "9007199254740992", ""])
    await expect(follow({ cursor })).rejects.toMatchObject({ status: 400 });
  await expect(follow({ waitMs: "NaN" })).rejects.toMatchObject({
    status: 400,
  });
  const shutdown = follow({ cursor: "2" });
  lifetime.abort();
  await expect(shutdown).rejects.toMatchObject({ name: "AbortError" });
  expect(bus.subscriberCount).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
