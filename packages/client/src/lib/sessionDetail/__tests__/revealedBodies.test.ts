import { describe, expect, it, vi } from "vitest";
import { RevealedBodies } from "../revealedBodies";

/** Hydration whose every answer the test decides. */
class ManualHydration {
  readonly calls: {
    ids: string[];
    wanted: () => string[];
    answer: (complete: boolean) => void;
  }[] = [];
  readonly failed = new Set<string>();
  readonly inFlight = new Set<string>();

  hydrate = (ids: Iterable<string>, wants = (_id: string) => true) => {
    const requested = [...ids];
    if (requested.length === 0) return Promise.resolve(true);
    for (const id of requested) {
      this.failed.delete(id);
      this.inFlight.add(id);
    }
    return new Promise<boolean>((resolve) => {
      this.calls.push({
        ids: requested,
        wanted: () => requested.filter(wants),
        answer: resolve,
      });
    });
  };

  statusOf = (ids: Iterable<string>) => {
    const asked = [...ids];
    if (asked.some((id) => this.inFlight.has(id))) return "loading";
    return asked.some((id) => this.failed.has(id)) ? "error" : "idle";
  };

  async settle(call: number, failedIds: string[] = []): Promise<void> {
    for (const id of failedIds) this.failed.add(id);
    this.finish(call, failedIds.length === 0);
    await flush();
  }

  finish(call: number, complete: boolean): void {
    for (const id of this.calls[call]?.ids ?? []) this.inFlight.delete(id);
    this.calls[call]?.answer(complete);
  }

  /** Resolve without a result, as when the loaded window was replaced. */
  async abandon(call: number): Promise<void> {
    this.finish(call, false);
    await flush();
  }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup() {
  const hydration = new ManualHydration();
  const bodies = new RevealedBodies(hydration);
  const reveal = async (...ids: string[]) => {
    bodies.reveal(new Set(ids));
    await flush();
  };
  return { hydration, bodies, reveal };
}

describe("RevealedBodies", () => {
  it("requests each displayed body once, and only what newly appeared", async () => {
    const { hydration, bodies, reveal } = setup();
    await reveal();
    expect(hydration.calls).toHaveLength(0);
    expect(bodies.phase()).toBe("idle");

    await reveal("a", "b");
    await reveal("a", "b", "older");
    expect(hydration.calls.map((call) => call.ids)).toEqual([
      ["a", "b"],
      ["older"],
    ]);
    expect(bodies.phase()).toBe("loading");

    await hydration.settle(0);
    expect(bodies.phase()).toBe("loading");
    await hydration.settle(1);
    expect(bodies.phase()).toBe("loaded");
  });

  it("keeps a failure on screen until retry, and retries only failures", async () => {
    const { hydration, bodies, reveal } = setup();
    const listener = vi.fn();
    bodies.subscribe(listener);
    await reveal("a", "b");
    await hydration.settle(0, ["b"]);
    // What did not fail is looked at again before it counts as loaded.
    await hydration.settle(1);
    expect(bodies.statusOf(["a"])).toBe("loading");
    expect(bodies.statusOf(["b"])).toBe("error");
    expect(bodies.statusOf(["a", "b"])).toBe("loading");
    expect(bodies.phase()).toBe("error");

    await reveal("b");
    expect(hydration.calls).toHaveLength(2);

    listener.mockClear();
    bodies.retry();
    expect(bodies.statusOf(["b"])).toBe("loading");
    expect(listener).toHaveBeenCalled();
    await flush();
    expect(hydration.calls[2]?.ids).toEqual(["b"]);
    await hydration.settle(2);
    expect(bodies.phase()).toBe("loaded");
  });

  it("forgets hidden rows, so showing them again asks again", async () => {
    const { hydration, bodies, reveal } = setup();
    await reveal("a");
    await hydration.settle(0, ["a"]);
    expect(bodies.phase()).toBe("error");
    await reveal();
    expect(bodies.phase()).toBe("idle");
    await reveal("a");
    expect(hydration.calls).toHaveLength(2);

    // Collapsed while loading: a late result has nothing to report.
    await reveal();
    await hydration.settle(1);
    expect(bodies.phase()).toBe("idle");
  });

  it("wants a body only while it is revealed, and lets its newest request report", async () => {
    const { hydration, bodies, reveal } = setup();
    await reveal("a", "b");
    await reveal("b");
    expect(hydration.calls[0]?.wanted()).toEqual(["b"]);
    await reveal("a", "b");
    // The first request answers for "b" alone, although "a" is back.
    expect(hydration.calls[0]?.wanted()).toEqual(["b"]);
    expect(hydration.calls[1]?.wanted()).toEqual(["a"]);
    await hydration.settle(0, ["a", "b"]);
    expect(bodies.statusOf(["b"])).toBe("error");
    expect(bodies.statusOf(["a"])).toBe("loading");
  });

  it("reports bodies that render before their request does", async () => {
    const { hydration, bodies, reveal } = setup();
    await reveal("a");
    hydration.finish(0, true);
    bodies.reveal(new Set());
    expect(bodies.phase()).toBe("loaded");
    await flush();
    expect(bodies.phase()).toBe("loaded");
  });

  it("asks once more when the window was replaced, then reports failure", async () => {
    const { hydration, bodies, reveal } = setup();
    await reveal("a");
    await hydration.abandon(0);
    expect(bodies.phase()).toBe("loading");
    expect(hydration.calls).toHaveLength(2);
    await hydration.abandon(1);
    expect(hydration.calls).toHaveLength(2);
    expect(bodies.statusOf(["a"])).toBe("error");
  });
});
