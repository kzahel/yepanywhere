import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLogger } from "../../src/logging/logger.js";
import { AutomatedLaunchGuard } from "../../src/supervisor/automated-launch-guard.js";

describe("AutomatedLaunchGuard", () => {
  let now = 0;
  const guard = (limit?: string) =>
    new AutomatedLaunchGuard({ limit, now: () => now });
  /** How many of `count` immediate launches are admitted. */
  const burst = (
    target: AutomatedLaunchGuard,
    caller: string,
    count: number,
  ) => {
    let admitted = 0;
    for (let i = 0; i < count; i++) if (!target.admit(caller)) admitted++;
    return admitted;
  };

  beforeEach(() => {
    now = 1_000_000;
    vi.spyOn(getLogger(), "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("allows a caller's burst, then only its refill", () => {
    const target = guard();
    expect(burst(target, "session:a", 443)).toBe(12);
    now += 19_000;
    expect(burst(target, "session:a", 5)).toBe(0);
    now += 1_000;
    expect(burst(target, "session:a", 5)).toBe(1);
    now += 60_000;
    expect(burst(target, "session:a", 10)).toBe(3);
  });

  it("bounds callers together, so spawned sessions cannot multiply the burst", () => {
    const target = guard();
    let admitted = 0;
    for (let i = 0; i < 100; i++) admitted += burst(target, `session:${i}`, 1);
    expect(admitted).toBe(24);
    now += 60_000;
    expect(burst(target, "session:new", 12)).toBe(6);
  });

  it("reports a machine-readable refusal and does not charge for it", () => {
    const target = guard("1,1");
    expect(target.admit("peer:b")).toBeUndefined();
    now += 15_000;
    expect(target.admit("peer:b")).toMatchObject({
      code: "automated_launch_rate_limited",
      retryAfterSeconds: 45,
    });
    expect(getLogger().warn).toHaveBeenCalledExactlyOnceWith(
      {
        event: "automated_launch_rate_limited",
        caller: "peer:b",
        scope: "caller",
        retryAfterSeconds: 45,
      },
      expect.any(String),
    );
    now += 45_000;
    expect(target.admit("peer:b")).toBeUndefined();
  });

  it("never refills beyond the burst or from a clock that moved back", () => {
    const target = guard("2,60");
    expect(burst(target, "operator", 5)).toBe(2);
    now -= 500_000;
    expect(burst(target, "operator", 5)).toBe(0);
    // Returning to a time already credited is not elapsed time.
    now += 500_000;
    expect(burst(target, "operator", 5)).toBe(0);
    now += 1_000;
    expect(burst(target, "operator", 5)).toBe(1);
    now += 3_600_000;
    expect(burst(target, "operator", 5)).toBe(2);
  });

  it("runs on a monotonic clock, whatever the wall clock does", () => {
    const wall = vi.spyOn(Date, "now").mockReturnValue(1_000_000_000);
    const target = new AutomatedLaunchGuard({ limit: "2,1" });
    expect(burst(target, "operator", 5)).toBe(2);
    wall.mockReturnValue(9_000_000_000);
    expect(burst(target, "operator", 5)).toBe(0);
    wall.mockReturnValue(1);
    const monotonic = performance.now();
    vi.spyOn(performance, "now").mockReturnValue(monotonic + 61_000);
    expect(burst(target, "operator", 5)).toBe(1);
  });

  it("forgets refilled callers and bounds the ones it remembers", () => {
    const target = guard("900000,900000");
    for (let i = 0; i < 1_500; i++) target.admit(`session:${i}`);
    expect(target.trackedCallers).toBe(1_000);
    now += 60_000;
    target.admit("session:new");
    expect(target.trackedCallers).toBe(1);
  });

  it("is disabled by 0 and keeps the default for an unusable value", () => {
    expect(burst(guard("0"), "operator", 100)).toBe(100);
    for (const value of ["", "nope", "0,5", "5,0", "5"])
      expect(burst(guard(value), "operator", 100)).toBe(12);
  });
});
