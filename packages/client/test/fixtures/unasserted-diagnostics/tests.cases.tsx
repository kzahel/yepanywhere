import { beforeEach, describe, expect, it, vi } from "vitest";
import { emitActError, emitLifecycleWarning } from "./emitters";

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("passes", () => {
  it("application output", () => {
    console.error("not wrapped in act( is only a phrase here");
    console.warn("application warning");
  });

  it("asserted spy", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    emitActError();
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  it("asserted through the console", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    emitActError();
    expect(console.error).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
  });
});

describe("fails", () => {
  it("plain error", () => {
    emitActError();
  });

  it("deprecated lifecycle warning", () => {
    emitLifecycleWarning();
  });

  it("silencing spy", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    emitActError();
    error.mockRestore();
  });

  it("spy asserted only before the emission", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(error).not.toHaveBeenCalled();
    emitActError();
    vi.restoreAllMocks();
  });
});

describe("beforeEach cleanup", () => {
  beforeEach(({ task }) => {
    return () => {
      if (task.name === "fails: its own cleanup emits") emitActError();
    };
  });
  it("fails: its own cleanup emits", () => {});
  it("passes: follows the emitting cleanup", () => {});
});

describe.concurrent("concurrent", () => {
  it("fails: slow emitter", async () => {
    await tick(20);
    emitActError();
    await tick(40);
  });
  it("passes: overlaps the emitter", async () => {
    await tick(40);
  });
});
