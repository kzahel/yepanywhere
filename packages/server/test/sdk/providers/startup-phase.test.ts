import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StartupPhaseTracker } from "../../../src/sdk/providers/startup-phase.js";

describe("provider worker startup phases", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("names the active phase when startup is slow and again when it is stopped", () => {
    const report = vi.fn();
    const startup = new StartupPhaseTracker(report, 10_000);
    startup.enter("read launch request");
    vi.advanceTimersByTime(40);
    startup.enter("verify Machine Control");
    vi.advanceTimersByTime(9_960);
    expect(report).toHaveBeenLastCalledWith(
      'Startup is slow: active phase "verify Machine Control"; read launch request 40ms, verify Machine Control 9960ms',
    );

    startup.stopped("launch failure");
    startup.stopped("runtime host IPC closed");
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.lastCall?.[0]).toContain(
      'Startup did not finish (launch failure): active phase "verify Machine Control"',
    );
  });

  it("stays silent once the worker is ready", () => {
    const report = vi.fn();
    const startup = new StartupPhaseTracker(report, 10_000);
    startup.enter("open runtime socket");
    startup.ready();
    vi.advanceTimersByTime(60_000);
    startup.stopped("SIGTERM");
    expect(report).not.toHaveBeenCalled();
  });
});
