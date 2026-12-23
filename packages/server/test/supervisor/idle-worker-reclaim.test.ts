import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import {
  type AdmissionTier,
  ProviderMemoryCapacityError,
} from "../../src/sdk/providers/provider-memory-budget.mjs";
import type {
  AgentSession,
  StartSessionOptions,
} from "../../src/sdk/providers/types.js";
import {
  IdleWorkerReclaimer,
  MAX_RECLAIMS_PER_LAUNCH,
} from "../../src/supervisor/idle-worker-reclaim.js";
import type { Process } from "../../src/supervisor/Process.js";
import { Supervisor } from "../../src/supervisor/Supervisor.js";
import { type BusEvent, EventBus } from "../../src/watcher/EventBus.js";
import { createControllableIterator } from "../process.test-support.js";
import { controlledProvider } from "../support/scripted-provider.js";

/** Hosts of the sessions a test places; the rest have none. */
const hosts = vi.hoisted(() => new Map<string, string>());
vi.mock("../../src/sdk/providers/provider-host-pool.js", async (original) => ({
  ...(await original<object>()),
  getActiveProviderHostId: () => (hosts.size ? "active" : undefined),
  getSessionProviderHostId: (id: string) => hosts.get(id),
  isSessionOnDrainingProviderHost: (id: string) => hosts.get(id) === "draining",
}));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  hosts.clear();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A supervisor whose provider refuses to run more than `capacity` workers. */
function fixture(
  capacity: number,
  overrides: (id: string) => Partial<AgentSession> = () => ({}),
) {
  const live = new Set<string>();
  const tiers: (AdmissionTier | undefined)[] = [];
  const events: BusEvent[] = [];
  const state = { capacity };
  const startSession = vi.fn(async (options: StartSessionOptions) => {
    tiers.push(options.admissionTier);
    if (live.size >= state.capacity) throw new ProviderMemoryCapacityError();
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
      ...overrides(id),
    };
  });
  const eventBus = new EventBus();
  eventBus.subscribe((event) => events.push(event));
  const supervisor = new Supervisor({
    // Host-owned, so the refusal arrives from the provider start.
    provider: Object.assign(controlledProvider({ startSession }), {
      runtimeOwner: "host" as const,
    }),
    idleTimeoutMs: 60_000,
    idlePreemptThresholdMs: 0,
    eventBus,
  });
  cleanups.push(async () => {
    await Promise.allSettled(
      supervisor.getAllProcesses().map((process) => process.abort()),
    );
  });
  const open = (
    id: string,
    options?: { preempt?: boolean; admissionTier?: AdmissionTier },
  ) =>
    supervisor.reactivateSession("/tmp/test", id, undefined, {}, options ?? {});
  /** Start a worker and wait until it has been idle for a measurable time. */
  const idle = async (id: string) => {
    const process = await open(id);
    await vi.waitFor(() => {
      expect(process.state.type).toBe("idle");
      expect(
        process.viewerLifecycle.reapEligibleSince()?.getTime() ?? 0,
      ).toBeLessThan(Date.now());
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    return process;
  };
  return { live, tiers, events, state, startSession, supervisor, open, idle };
}

describe("reclaiming idle workers for a refused launch", () => {
  it("stops the longest-idle worker, as an idle reap, and then launches", async () => {
    const f = fixture(2);
    const oldest = await f.idle("oldest");
    const newer = await f.idle("newer");

    await f.open("wanted");

    expect([...f.live]).toEqual(["newer", "wanted"]);
    expect(oldest.isTerminated || !f.supervisor.getProcess(oldest.id)).toBe(
      true,
    );
    expect(f.supervisor.getProcessForSession("newer")).toBe(newer);
    expect(f.events).toContainEqual(
      expect.objectContaining({
        type: "session-aborted",
        sessionId: "oldest",
        reason: "idle-reap",
      }),
    );
  });

  it("leaves viewed, busy, retained and input-holding workers alone", async () => {
    const f = fixture(4, (id) =>
      id === "retained"
        ? {
            getProviderRetention: () => ({
              retained: true,
              reasons: ["background-task"],
            }),
          }
        : {},
    );
    const viewed = await f.idle("viewed");
    const release = viewed.registerViewer();
    const retained = await f.open("retained");
    await vi.waitFor(() => expect(retained.state.type).toBe("idle"));
    const waiting = await f.idle("waiting");
    void waiting
      .handleToolApproval("Bash", { command: "ls" }, {
        signal: new AbortController().signal,
      } as Parameters<Process["handleToolApproval"]>[2])
      .catch(() => {});
    expect(waiting.state.type).toBe("waiting-input");
    const busy = await f.idle("busy");
    busy.queueMessage({ text: "work" });

    await expect(f.open("wanted")).rejects.toBeInstanceOf(
      ProviderMemoryCapacityError,
    );
    expect([...f.live]).toEqual(["viewed", "retained", "waiting", "busy"]);

    // The last viewer leaving makes that worker, and only it, reclaimable.
    release();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await f.open("wanted");
    expect([...f.live]).toEqual(["retained", "waiting", "busy", "wanted"]);
  });

  it("never stops a session for an auxiliary launch", async () => {
    const f = fixture(1);
    await f.idle("session");
    await expect(
      f.open("helper", { preempt: false, admissionTier: "auxiliary" }),
    ).rejects.toBeInstanceOf(ProviderMemoryCapacityError);
    expect([...f.live]).toEqual(["session"]);
    expect(f.tiers).toEqual(["interactive", "auxiliary"]);
  });

  it("marks agent-API and queued resumes automated, and a person's interactive", async () => {
    const f = fixture(10);
    const resume = (id: string, message: object) =>
      f.supervisor.resumeSession(id, "/tmp/test", { text: "go", ...message });
    await resume("person", {});
    await resume("agent", { metadata: { apiSubmissionId: "receipt" } });
    await resume("queue", { automaticSource: "project-queue" });
    expect(f.tiers).toEqual(["interactive", "automated", "automated"]);
  });

  it("stops a bounded number of workers and then reports the refusal", async () => {
    const f = fixture(10);
    const processes = new Map<string, Process>();
    for (let i = 0; i < MAX_RECLAIMS_PER_LAUNCH + 2; i++) {
      const process = await f.idle(`idle-${i}`);
      processes.set(process.id, process);
    }
    const step = vi.fn(async () => {
      throw new ProviderMemoryCapacityError("still full");
    });
    const admit = new IdleWorkerReclaimer({
      processes,
      minIdleMs: 0,
      retryDelaysMs: [0],
    }).admission({ admissionTier: "automated" });
    await expect(admit(step)).rejects.toThrow("still full");
    expect([...f.live]).toEqual(["idle-4", "idle-5"]);
    // The bound is per launch, not per admission step.
    await expect(admit(step)).rejects.toThrow("still full");
    expect(f.live.size).toBe(2);
  });

  it("does not stop workers that are not yet idle long enough, or for other errors", async () => {
    const f = fixture(10);
    const process = await f.idle("recent");
    const options = {
      processes: new Map([[process.id, process]]),
      retryDelaysMs: [0],
    };
    const launch = { admissionTier: "interactive" as const };
    await expect(
      new IdleWorkerReclaimer({ ...options, minIdleMs: 60_000 }).admission(
        launch,
      )(async () => {
        throw new ProviderMemoryCapacityError();
      }),
    ).rejects.toBeInstanceOf(ProviderMemoryCapacityError);
    await expect(
      new IdleWorkerReclaimer({ ...options, minIdleMs: 0 }).admission(launch)(
        async () => {
          throw new Error("unrelated");
        },
      ),
    ).rejects.toThrow("unrelated");
    expect(f.live.has("recent")).toBe(true);
  });

  it("waits for verified shutdown before retrying", async () => {
    const stopping = Promise.withResolvers<void>();
    let gone = false;
    const f = fixture(1, (id) =>
      id === "slow"
        ? {
            isProcessAlive: () => !gone,
            abort: async () => {
              await stopping.promise;
              gone = true;
              f.live.delete("slow");
            },
          }
        : {},
    );
    await f.idle("slow");
    const launch = f.open("wanted");
    await vi.waitFor(() =>
      expect(
        f.supervisor.getProcessForSession("slow")
          ?.hasUnverifiedProviderOwnership,
      ).toBe(true),
    );
    expect(f.startSession).toHaveBeenCalledTimes(2);
    stopping.resolve();
    await launch;
    expect([...f.live]).toEqual(["wanted"]);
  });

  it.each(["queueMessageToSession", "resumeSession"] as const)(
    "leaves a worker alone while %s prepares its input",
    async (send) => {
      const commands = Promise.withResolvers<[]>();
      const f = fixture(1, () => ({
        supportedCommands: vi
          .fn(async () => [])
          .mockImplementation(() => commands.promise),
      }));
      const process = await f.idle("preparing");
      const message = { text: "/review the change" };
      const sent =
        send === "resumeSession"
          ? f.supervisor.resumeSession("preparing", "/tmp/test", message)
          : f.supervisor.queueMessageToSession(
              "preparing",
              "/tmp/test",
              message,
            );
      await new Promise((resolve) => setTimeout(resolve, 5));
      // Nothing but the preparation itself shows that input is on its way.
      expect(process.state.type).toBe("idle");
      expect(process.queueDepth).toBe(0);

      await expect(f.open("wanted")).rejects.toBeInstanceOf(
        ProviderMemoryCapacityError,
      );
      expect(process.viewerLifecycle.reapNow()).toBe(false);
      expect([...f.live]).toEqual(["preparing"]);

      commands.resolve([]);
      await sent;
      expect(process.isTerminated).toBe(false);
      expect(process.state.type).toBe("in-turn");
    },
  );

  it("shares one stop between launches refused together", async () => {
    const stopping = Promise.withResolvers<void>();
    const aborted: string[] = [];
    const f = fixture(2, (id) => ({
      abort: async () => {
        aborted.push(id);
        await stopping.promise;
        f.live.delete(id);
        // This one stop frees enough for both launches.
        f.state.capacity = 3;
      },
      isProcessAlive: () => f.live.has(id),
    }));
    await f.idle("oldest");
    await f.idle("newer");

    const launches = Promise.all([f.open("first"), f.open("second")]);
    await vi.waitFor(() => expect(f.startSession).toHaveBeenCalledTimes(4));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(aborted).toEqual(["oldest"]);
    // One that arrives during the stop waits for it too.
    stopping.resolve();
    await launches;
    expect(aborted).toEqual(["oldest"]);
    expect([...f.live].sort()).toEqual(["first", "newer", "second"]);
  });

  it("tries again before stopping a worker when one stopped since the refusal", async () => {
    const f = fixture(10);
    const processes = new Map<string, Process>();
    for (const id of ["oldest", "newer"]) {
      const process = await f.idle(id);
      processes.set(process.id, process);
    }
    const reclaimer = new IdleWorkerReclaimer({
      processes,
      minIdleMs: 0,
      retryDelaysMs: [0],
    });
    const launch = { admissionTier: "automated" as const };
    const sampled = Promise.withResolvers<void>();
    let samples = 0;
    // Samples memory before the other launch's stop and reports after it.
    const late = reclaimer.admission(launch)(async () => {
      if (samples++) return "admitted";
      await sampled.promise;
      throw new ProviderMemoryCapacityError();
    });
    let refused = false;
    await reclaimer.admission(launch)(() => {
      if (refused) return;
      refused = true;
      throw new ProviderMemoryCapacityError();
    });
    expect([...f.live]).toEqual(["newer"]);
    sampled.resolve();
    expect(await late).toBe("admitted");
    expect([...f.live]).toEqual(["newer"]);
  });

  it("does not count a worker whose provider group survived as stopped", async () => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await once(child, "exit");
    const f = fixture(1, (id) =>
      id === "stuck"
        ? {
            // The wrapper is gone, but the host reports a surviving group.
            pid: child.pid,
            isProcessAlive: () => true,
            abort: async () => {
              throw new Error("1 provider runtime process group(s) survived");
            },
          }
        : {},
    );
    const stuck = await f.idle("stuck");
    await expect(f.open("wanted")).rejects.toBeInstanceOf(
      ProviderMemoryCapacityError,
    );
    // Refused once and never retried, since nothing was freed.
    expect(f.startSession).toHaveBeenCalledTimes(2);
    expect(stuck.hasUnverifiedProviderOwnership).toBe(true);
    expect(f.supervisor.getProcessForSession("stuck")).toBe(stuck);
    await expect(f.open("stuck")).rejects.toThrow(/teardown/);
  });

  it("rechecks the caller before every retry", async () => {
    const f = fixture(10);
    const process = await f.idle("idle");
    const step = vi.fn(async () => {
      throw new ProviderMemoryCapacityError();
    });
    await expect(
      new IdleWorkerReclaimer({
        processes: new Map([[process.id, process]]),
        minIdleMs: 0,
      }).admission({
        admissionTier: "automated",
        beforeRetry: async () => {
          throw new Error("authority ended");
        },
      })(step),
    ).rejects.toThrow("authority ended");
    expect(step).toHaveBeenCalledOnce();
  });

  it.each([
    ["system headroom", ["draining", "active"], ["old-draining"]],
    ["provider budget", ["active", "draining"], ["old-active"]],
    // Nothing on the preferred host is left to stop.
    ["system headroom", ["active", "active"], ["old-active"]],
    ["provider budget", ["draining", "draining"], ["old-draining"]],
  ])(
    "for a %s refusal with idle workers on %j stops %j first",
    async (limit, [preferred, other], [expected]) => {
      const f = fixture(10);
      const processes = new Map<string, Process>();
      const place = async (id: string, host: string) => {
        const process = await f.idle(id);
        processes.set(process.id, process);
        hosts.set(id, host);
      };
      // The other group's worker is idle longest, unless both are one group.
      if (preferred !== other) await place(`old-${other}`, other!);
      await place(`old-${preferred}`, preferred!);
      await place(`new-${preferred}`, preferred!);
      let refused = false;
      await new IdleWorkerReclaimer({
        processes,
        minIdleMs: 0,
        retryDelaysMs: [0],
      }).admission({ admissionTier: "interactive" })(() => {
        if (refused) return;
        refused = true;
        throw new ProviderMemoryCapacityError(
          `Provider launch refused for ${limit} (live estimate)`,
        );
      });
      expect([...processes.values()].map((p) => p.sessionId)).toContain(
        expected,
      );
      expect(f.live.has(expected!)).toBe(false);
      expect(f.live.size).toBe(processes.size - 1);
    },
  );
});
