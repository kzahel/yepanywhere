import { describe, expect, it } from "vitest";
import {
  SourceVersionedSingleFlight,
  type LastWaiterPolicy,
  type SourceVersionedWorkResult,
} from "../../src/lib/sourceVersionedSingleFlight.js";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function successful<T>(
  result: SourceVersionedWorkResult<T>,
): Extract<
  SourceVersionedWorkResult<T>,
  { status: "computed" | "hit" | "joined" }
> {
  if (result.status === "stale") {
    throw new Error("Expected accepted source-versioned work");
  }
  return result;
}

describe("SourceVersionedSingleFlight", () => {
  it("runs one computation for concurrent callers of one source version", async () => {
    const gate = deferred<string>();
    let workStarts = 0;
    const work = new SourceVersionedSingleFlight<string, string>({
      maxRetainedBytes: 1024,
      estimateBytes: (value) => value.length,
    });

    const requests = Array.from({ length: 20 }, () =>
      work.run({
        key: "session-1:children",
        sourceVersion: "mtime=10:size=100",
        compute: async () => {
          workStarts += 1;
          return gate.promise;
        },
        isCurrent: async () => true,
      }),
    );

    await Promise.resolve();
    expect(workStarts).toBe(1);
    gate.resolve("projection");
    const results = await Promise.all(requests);

    expect(
      results.filter((result) => result.status === "computed"),
    ).toHaveLength(1);
    expect(results.filter((result) => result.status === "joined")).toHaveLength(
      19,
    );
    expect(results.map((result) => successful(result).value)).toEqual(
      Array.from({ length: 20 }, () => "projection"),
    );
    expect(work.getStats()).toMatchObject({
      cacheHits: 0,
      joinedCalls: 19,
      workStarts: 1,
      retainedEntries: 1,
      retainedBytes: 10,
      inFlight: 0,
    });
  });

  it("serves an accepted exact version without recomputing", async () => {
    let workStarts = 0;
    const work = new SourceVersionedSingleFlight<string, string>({
      maxRetainedBytes: 1024,
      estimateBytes: (value) => value.length,
    });
    const options = {
      key: "session-1:children",
      sourceVersion: "v1",
      compute: async () => {
        workStarts += 1;
        return "projection";
      },
      isCurrent: async () => true,
    };

    expect((await work.run(options)).status).toBe("computed");
    expect((await work.run(options)).status).toBe("hit");
    expect(workStarts).toBe(1);
  });

  it("coalesces current work that is deliberately not retained", async () => {
    const gate = deferred<string>();
    let workStarts = 0;
    const work = new SourceVersionedSingleFlight<string, string>({
      maxRetainedBytes: 1024,
      estimateBytes: (value) => value.length,
      shouldRetain: () => false,
    });
    const run = () =>
      work.run({
        key: "session-1:children",
        sourceVersion: "v1",
        compute: async () => {
          workStarts += 1;
          return gate.promise;
        },
        isCurrent: async () => true,
      });

    const first = run();
    const second = run();
    await Promise.resolve();
    expect(workStarts).toBe(1);
    gate.resolve("projection");

    expect(await first).toMatchObject({
      status: "computed",
      retained: false,
      value: "projection",
    });
    expect(await second).toMatchObject({
      status: "joined",
      retained: false,
      value: "projection",
    });
    expect(work.getStats()).toMatchObject({
      joinedCalls: 1,
      retainedBytes: 0,
      retainedEntries: 0,
      trackedKeys: 0,
      unretainedCompletions: 1,
      workStarts: 1,
    });

    const third = run();
    await Promise.resolve();
    expect(workStarts).toBe(2);
    gate.resolve("projection");
    await third;
  });

  it("can return an unretained result after its source fence moves", async () => {
    const gate = deferred<string>();
    let currentVersion = "v1";
    const work = new SourceVersionedSingleFlight<string, string>({
      acceptUnretainedWhenStale: true,
      maxRetainedBytes: 1024,
      estimateBytes: (value) => value.length,
      shouldRetain: () => false,
    });
    const pending = work.run({
      key: "session-1:children",
      sourceVersion: "v1",
      compute: async () => gate.promise,
      isCurrent: async (version) => currentVersion === version,
    });

    currentVersion = "v2";
    gate.resolve("best effort");

    await expect(pending).resolves.toMatchObject({
      status: "computed",
      retained: false,
      value: "best effort",
    });
    expect(work.getStats()).toMatchObject({
      retainedEntries: 0,
      staleCompletions: 0,
      unretainedCompletions: 1,
    });
  });

  it("does not let stale unretained work evict a newer retained value", async () => {
    const oldGate = deferred<string>();
    const newGate = deferred<string>();
    let currentVersion = "v1";
    const work = new SourceVersionedSingleFlight<string, string>({
      acceptUnretainedWhenStale: true,
      maxRetainedBytes: 1024,
      estimateBytes: (value) => value.length,
      shouldRetain: (value) => value !== "old best effort",
    });
    const oldRun = work.run({
      key: "session-1:children",
      sourceVersion: "v1",
      compute: async () => oldGate.promise,
      isCurrent: async (version) => currentVersion === version,
    });

    currentVersion = "v2";
    const newRun = work.run({
      key: "session-1:children",
      sourceVersion: "v2",
      compute: async () => newGate.promise,
      isCurrent: async (version) => currentVersion === version,
    });
    newGate.resolve("new retained");
    await expect(newRun).resolves.toMatchObject({
      status: "computed",
      retained: true,
      value: "new retained",
    });

    oldGate.resolve("old best effort");
    await expect(oldRun).resolves.toMatchObject({
      status: "computed",
      retained: false,
      value: "old best effort",
    });
    expect(work.getAccepted("session-1:children")).toMatchObject({
      sourceVersion: "v2",
      value: "new retained",
    });
  });

  it("exposes the latest accepted value without a freshness claim", async () => {
    const work = new SourceVersionedSingleFlight<string, string>({
      maxRetainedBytes: 1024,
      estimateBytes: (value) => value.length,
    });

    expect(work.getAccepted("session-1:children")).toBeUndefined();
    await work.run({
      key: "session-1:children",
      sourceVersion: "v1",
      compute: async () => "projection",
      isCurrent: async () => true,
    });

    expect(work.getAccepted("session-1:children")).toEqual({
      sourceVersion: "v1",
      value: "projection",
    });
    expect(work.getStats()).toMatchObject({ acceptedPeeks: 1 });
  });

  it("passes the last accepted version into an incremental rebuild", async () => {
    const work = new SourceVersionedSingleFlight<string, string>({
      maxRetainedBytes: 1024,
      estimateBytes: (value) => value.length,
    });
    await work.run({
      key: "session-1:children",
      sourceVersion: "size=100",
      compute: async () => "first",
      isCurrent: async () => true,
    });

    const next = await work.run({
      key: "session-1:children",
      sourceVersion: "size=120",
      compute: async (previous) =>
        `${previous?.sourceVersion}:${previous?.value}:append`,
      isCurrent: async () => true,
    });

    expect(successful(next).value).toBe("size=100:first:append");
    expect(work.getStats()).toMatchObject({
      retainedEntries: 1,
      retainedBytes: "size=100:first:append".length,
    });
  });

  it("discards a late completion after a newer source version is observed", async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    let currentVersion = "v1";
    const work = new SourceVersionedSingleFlight<string, string>({
      maxRetainedBytes: 1024,
      estimateBytes: (value) => value.length,
    });

    const oldRequest = work.run({
      key: "session-1:children",
      sourceVersion: "v1",
      compute: async () => first.promise,
      isCurrent: async (version) => currentVersion === version,
    });
    currentVersion = "v2";
    const newRequest = work.run({
      key: "session-1:children",
      sourceVersion: "v2",
      compute: async () => second.promise,
      isCurrent: async (version) => currentVersion === version,
    });

    second.resolve("new");
    expect(successful(await newRequest).value).toBe("new");
    first.resolve("old");
    await expect(oldRequest).resolves.toEqual({
      status: "stale",
      sourceVersion: "v1",
      previous: { sourceVersion: "v2", value: "new" },
    });

    const retained = await work.run({
      key: "session-1:children",
      sourceVersion: "v2",
      compute: async () => "unexpected",
      isCurrent: async () => true,
    });
    expect(retained).toMatchObject({ status: "hit", value: "new" });
    expect(work.getStats()).toMatchObject({ staleCompletions: 1 });
  });

  it("classifies an obsolete failed computation as stale", async () => {
    const oldGate = deferred<string>();
    let currentVersion = "v1";
    const work = new SourceVersionedSingleFlight<string, string>({
      maxRetainedBytes: 1024,
      estimateBytes: (value) => value.length,
    });

    const oldRequest = work.run({
      key: "session-1:children",
      sourceVersion: "v1",
      compute: async () => oldGate.promise,
      isCurrent: async (version) => currentVersion === version,
    });
    currentVersion = "v2";
    const newRequest = work.run({
      key: "session-1:children",
      sourceVersion: "v2",
      compute: async () => "new",
      isCurrent: async (version) => currentVersion === version,
    });

    expect(successful(await newRequest).value).toBe("new");
    oldGate.reject(new Error("obsolete read failed"));
    await expect(oldRequest).resolves.toEqual({
      status: "stale",
      sourceVersion: "v1",
      previous: { sourceVersion: "v2", value: "new" },
    });
    expect(work.getStats()).toMatchObject({
      failures: 1,
      staleCompletions: 1,
      retainedEntries: 1,
    });
  });

  it("does not let a delayed older observation suppress current-version work", async () => {
    const currentGate = deferred<string>();
    const oldGate = deferred<string>();
    const currentVersion = "v2";
    const work = new SourceVersionedSingleFlight<string, string>({
      maxRetainedBytes: 1024,
      estimateBytes: (value) => value.length,
    });

    const currentRequest = work.run({
      key: "session-1:children",
      sourceVersion: "v2",
      compute: async () => currentGate.promise,
      isCurrent: async (version) => currentVersion === version,
    });
    const delayedOldRequest = work.run({
      key: "session-1:children",
      sourceVersion: "v1",
      compute: async () => oldGate.promise,
      isCurrent: async (version) => currentVersion === version,
    });

    currentGate.resolve("current");
    expect(successful(await currentRequest).value).toBe("current");
    oldGate.resolve("old");
    expect((await delayedOldRequest).status).toBe("stale");
    expect(
      await work.run({
        key: "session-1:children",
        sourceVersion: "v2",
        compute: async () => "unexpected",
        isCurrent: async () => true,
      }),
    ).toMatchObject({ status: "hit", value: "current" });
  });

  it("clears failed work so the same source version can retry", async () => {
    let attempts = 0;
    const work = new SourceVersionedSingleFlight<string, string>({
      maxRetainedBytes: 1024,
      estimateBytes: (value) => value.length,
    });
    const options = {
      key: "session-1:children",
      sourceVersion: "v1",
      compute: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("read failed");
        return "recovered";
      },
      isCurrent: async () => true,
    };

    await expect(work.run(options)).rejects.toThrow("read failed");
    expect(successful(await work.run(options)).value).toBe("recovered");
    expect(attempts).toBe(2);
    expect(work.getStats()).toMatchObject({ failures: 1, inFlight: 0 });
  });

  it("discards work invalidated while its source read is in flight", async () => {
    const gate = deferred<string>();
    const work = new SourceVersionedSingleFlight<string, string>({
      maxRetainedBytes: 1024,
      estimateBytes: (value) => value.length,
    });
    const pending = work.run({
      key: "session-1:children",
      sourceVersion: "v1",
      compute: async () => gate.promise,
      isCurrent: async () => true,
    });

    work.invalidate("session-1:children");
    gate.resolve("obsolete");
    expect((await pending).status).toBe("stale");
    expect(work.getStats()).toMatchObject({
      retainedEntries: 0,
      retainedBytes: 0,
      inFlight: 0,
    });
  });

  it("evicts least-recent accepted values to stay within the byte budget", async () => {
    const work = new SourceVersionedSingleFlight<string, string>({
      maxRetainedBytes: 10,
      estimateBytes: (value) => value.length,
    });
    const run = (key: string, value: string) =>
      work.run({
        key,
        sourceVersion: "v1",
        compute: async () => value,
        isCurrent: async () => true,
      });

    await run("a", "123456");
    await run("b", "abcdef");
    expect(work.getStats()).toMatchObject({
      evictions: 1,
      trackedKeys: 1,
      retainedEntries: 1,
      retainedBytes: 6,
    });
    expect((await run("b", "unexpected")).status).toBe("hit");
    expect((await run("a", "rebuild")).status).toBe("computed");
  });

  describe("waiter interest", () => {
    /** Work whose computations settle only when the test says so. */
    function controlled(options?: {
      lastWaiterPolicy?: LastWaiterPolicy;
      shouldRetain?: () => boolean;
    }) {
      const work = new SourceVersionedSingleFlight<string, string>({
        maxRetainedBytes: 1024,
        estimateBytes: (value) => value.length,
        ...options,
      });
      const computes: Array<
        ReturnType<typeof deferred<string>> & { signal: AbortSignal }
      > = [];
      let currentVersion = "v1";
      const run = (signal?: AbortSignal, sourceVersion = currentVersion) =>
        work.run({
          key: "session-1",
          sourceVersion,
          signal,
          compute: (_previous, ownerSignal) => {
            const gate = deferred<string>();
            computes.push({ ...gate, signal: ownerSignal });
            return gate.promise;
          },
          isCurrent: (version) => version === currentVersion,
        });
      return {
        work,
        computes,
        run,
        moveSource: (version: string) => {
          currentVersion = version;
        },
      };
    }
    const stopping = {
      lastWaiterPolicy: "stop-on-last-waiter",
      shouldRetain: () => false,
    } as const;

    it("keeps computing for the waiter that stays", async () => {
      const { work, computes, run } = controlled(stopping);
      const leaving = new AbortController();
      const left = run(leaving.signal);
      const stayed = run(new AbortController().signal);
      await Promise.resolve();

      leaving.abort(new Error("navigated away"));
      await expect(left).rejects.toThrow("navigated away");
      expect(computes[0]?.signal.aborted).toBe(false);

      computes[0]?.resolve("projection");
      await expect(stayed).resolves.toMatchObject({
        status: "joined",
        value: "projection",
      });
      expect(computes).toHaveLength(1);
      expect(work.getStats()).toMatchObject({
        detachedWaiters: 1,
        stoppedWork: 0,
        inFlight: 0,
      });
    });

    it("never stops work that a caller without a signal wants", async () => {
      const { computes, run } = controlled(stopping);
      const leaving = new AbortController();
      const permanent = run();
      const left = run(leaving.signal);
      await Promise.resolve();
      leaving.abort();
      await expect(left).rejects.toBe(leaving.signal.reason);
      expect(computes[0]?.signal.aborted).toBe(false);
      computes[0]?.resolve("projection");
      expect(successful(await permanent).value).toBe("projection");
    });

    it("stops for the last waiter and gives a newcomer its own work", async () => {
      const { work, computes, run } = controlled(stopping);
      const [first, second] = [new AbortController(), new AbortController()];
      const left = [run(first.signal), run(second.signal)];
      await Promise.resolve();
      first.abort();
      second.abort();
      const outcomes = await Promise.allSettled(left);
      expect(outcomes.map(({ status }) => status)).toEqual([
        "rejected",
        "rejected",
      ]);
      expect(computes[0]?.signal.aborted).toBe(true);

      const fresh = run(new AbortController().signal);
      await Promise.resolve();
      expect(computes).toHaveLength(2);
      expect(computes[1]?.signal.aborted).toBe(false);
      expect(work.getStats()).toMatchObject({ stoppedWork: 1, inFlight: 2 });

      // The stopped computation ignored its signal and finished anyway.
      computes[0]?.resolve("abandoned");
      computes[1]?.resolve("fresh");
      expect(await fresh).toMatchObject({ status: "computed", value: "fresh" });
      await Promise.resolve();
      expect(work.getStats()).toMatchObject({
        failures: 0,
        inFlight: 0,
        trackedKeys: 0,
      });
    });

    it("never retains what stopped work produced", async () => {
      const { work, computes, run } = controlled({
        lastWaiterPolicy: "stop-on-last-waiter",
      });
      const leaving = new AbortController();
      const left = run(leaving.signal);
      await Promise.resolve();
      leaving.abort();
      await expect(left).rejects.toBe(leaving.signal.reason);
      computes[0]?.resolve("abandoned");
      await new Promise(setImmediate);
      expect(work.getAccepted("session-1")).toBeUndefined();
      expect(work.getStats()).toMatchObject({ inFlight: 0, trackedKeys: 0 });
    });

    it("fences a newcomer's source version across a stopped generation", async () => {
      const { computes, run, moveSource } = controlled(stopping);
      const leaving = new AbortController();
      const left = run(leaving.signal);
      await Promise.resolve();
      leaving.abort();
      await expect(left).rejects.toBe(leaving.signal.reason);

      const sameVersion = run(new AbortController().signal, "v1");
      moveSource("v2");
      const newVersion = run(new AbortController().signal, "v2");
      await Promise.resolve();
      expect(computes).toHaveLength(3);
      computes[2]?.resolve("new");
      computes[1]?.resolve("old");
      computes[0]?.reject(new Error("stopped"));
      expect(await newVersion).toMatchObject({ value: "new" });
      expect((await sameVersion).status).toBe("stale");
    });

    it("finishes and retains abandoned work by default", async () => {
      const { work, computes, run } = controlled();
      const leaving = new AbortController();
      const left = run(leaving.signal);
      await Promise.resolve();
      leaving.abort();
      await expect(left).rejects.toBe(leaving.signal.reason);
      expect(computes[0]?.signal.aborted).toBe(false);
      computes[0]?.resolve("reusable");
      await new Promise(setImmediate);
      expect((await run()).status).toBe("hit");
      expect(work.getStats()).toMatchObject({
        detachedWaiters: 1,
        stoppedWork: 0,
        workStarts: 1,
      });
    });

    it("starts nothing for a caller that has already left", async () => {
      const { work, computes, run } = controlled(stopping);
      await expect(run(AbortSignal.abort(new Error("gone")))).rejects.toThrow(
        "gone",
      );
      expect(computes).toHaveLength(0);
      expect(work.getStats()).toMatchObject({ workStarts: 0, trackedKeys: 0 });
    });

    it("removes its abort listener whether a waiter leaves or is served", async () => {
      const { computes, run } = controlled(stopping);
      const live = new Set<unknown>();
      const observed = () => {
        const controller = new AbortController();
        const { signal } = controller;
        const add = signal.addEventListener.bind(signal);
        const remove = signal.removeEventListener.bind(signal);
        signal.addEventListener = (type: string, listener: never) => {
          const once = () => {
            live.delete(listener);
            (listener as () => void)();
          };
          live.add(listener);
          wrapped.set(listener, once);
          add(type, once, { once: true });
        };
        signal.removeEventListener = (type: string, listener: never) => {
          live.delete(listener);
          remove(type, wrapped.get(listener) ?? listener);
        };
        return controller;
      };
      const wrapped = new Map<unknown, () => void>();
      const [served, leaving, failed] = [observed(), observed(), observed()];
      const results = [run(served.signal), run(leaving.signal)];
      await Promise.resolve();
      expect(live.size).toBe(2);
      leaving.abort();
      expect(live.size).toBe(1);
      computes[0]?.resolve("projection");
      await Promise.allSettled(results);
      expect(live.size).toBe(0);

      const failing = run(failed.signal);
      await Promise.resolve();
      expect(live.size).toBe(1);
      computes[1]?.reject(new Error("read failed"));
      await expect(failing).rejects.toThrow("read failed");
      expect(live.size).toBe(0);
    });
  });
});
