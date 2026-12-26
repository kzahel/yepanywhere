import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderName } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMetadataService } from "../../src/metadata/index.js";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import { PROVIDER_HOST_FEATURE } from "../../src/sdk/providers/provider-host-features.js";
import type {
  AgentSession,
  StartSessionOptions,
} from "../../src/sdk/providers/types.js";
import type { UserMessage } from "../../src/sdk/types.js";
import {
  DrainingHostTransition,
  type DrainingHostTransitionOptions,
} from "../../src/supervisor/draining-host-transition.js";
import type { Process } from "../../src/supervisor/Process.js";
import { Supervisor } from "../../src/supervisor/Supervisor.js";
import { createControllableIterator } from "../process.test-support.js";
import { controlledProvider } from "../support/scripted-provider.js";
import type { ModelSettings } from "../../src/supervisor/model-settings.js";

/** Which host owns each session's worker, as the pool would report it. */
const hosts = vi.hoisted(() => ({
  active: "base",
  sessions: new Map<string, string>(),
  status: {} as Record<string, unknown> | Error,
}));
vi.mock("../../src/sdk/providers/provider-host-pool.js", async (original) => ({
  ...(await original<object>()),
  getActiveProviderHostId: () => hosts.active,
  getSessionProviderHostId: (id: string) => hosts.sessions.get(id),
  isSessionOnDrainingProviderHost: (id: string) =>
    hosts.sessions.has(id) && hosts.sessions.get(id) !== hosts.active,
}));
vi.mock(
  "../../src/sdk/providers/provider-runtime-host.js",
  async (original) => ({
    ...(await original<object>()),
    getProviderHostStatus: async () => {
      if (hosts.status instanceof Error) throw hosts.status;
      return hosts.status;
    },
  }),
);

const cleanups: (() => Promise<void>)[] = [];
let projectPath: string;
beforeEach(async () => {
  projectPath = await mkdtemp(join(tmpdir(), "draining-"));
  // Memory admission is off unless a test turns it on.
  vi.stubEnv("YEP_PROVIDER_MEMORY_LIMIT_MIB", "0");
  hosts.active = "base";
  hosts.sessions.clear();
  hosts.status = { features: Object.values(PROVIDER_HOST_FEATURE) };
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllEnvs();
  await rm(projectPath, { recursive: true, force: true });
});

const native = (id: string) => ({
  native: { id, family: "claude", storageScope: "scope" },
});
const settings: ModelSettings = { globalInstructions: "be brief" };

function fixture(
  options: {
    provider?: ProviderName;
    maxWorkers?: number;
    session?: () => Partial<AgentSession>;
  } = {},
) {
  const live = new Map<string, string>();
  const starts: StartSessionOptions[] = [];
  const queues: MessageQueue[] = [];
  const startSession = vi.fn(async (start: StartSessionOptions) => {
    const id = start.resumeSessionId!;
    // One worker per session, whichever host runs it.
    if (live.has(id)) throw new Error("already has a live or closing runtime");
    starts.push(start);
    live.set(id, hosts.active);
    hosts.sessions.set(id, hosts.active);
    const stream = createControllableIterator();
    stream.push({ type: "system", subtype: "init", session_id: id });
    if (starts.length === 1) stream.push({ type: "result", session_id: id });
    const queue = new MessageQueue();
    queues.push(queue);
    return {
      queue,
      iterator: stream.iterator,
      abort: async () => {
        live.delete(id);
        hosts.sessions.delete(id);
        stream.finish();
      },
      ...(starts.length === 1 ? options.session?.() : {}),
    };
  });
  const provider = Object.assign(controlledProvider({ startSession }), {
    name: options.provider ?? "claude",
    runtimeOwner: "host" as const,
    supportsNativeResumeSource: true,
    isInstalled: async () => true,
  });
  const resolveNativeSessionSource = vi.fn(
    async (id: string) => native(id) as never,
  );
  const supervisor = new Supervisor({
    provider,
    idleTimeoutMs: 60_000,
    maxWorkers: options.maxWorkers,
    resolveNativeSessionSource,
  });
  cleanups.push(async () => {
    await Promise.allSettled(
      supervisor.getAllProcesses().map((process) => process.abort()),
    );
    await supervisor.stopBackgroundTasks();
  });
  /** An idle worker on the base host, which then starts draining. */
  const drainingIdle = async (id = "session", launch: ModelSettings = {}) => {
    hosts.active = "base";
    const process = await supervisor.reactivateSession(
      projectPath,
      id,
      "acceptEdits",
      launch,
    );
    await vi.waitFor(() => expect(process.state.type).toBe("idle"));
    hosts.active = "r-new";
    return process;
  };
  const send = {
    configureAndQueue: async (text: string, requested = settings) => {
      const sent = await supervisor.queueMessageToSession(
        "session",
        projectPath,
        { text },
        undefined,
        requested,
      );
      if (!sent.success) throw new Error(sent.error);
      return sent.process;
    },
    resumeOrDeliver: async (text: string, requested = settings) => {
      const sent = await supervisor.resumeSession(
        "session",
        projectPath,
        { text },
        undefined,
        requested,
      );
      return "id" in sent ? sent : undefined;
    },
  };
  return {
    live,
    starts,
    queues,
    startSession,
    provider,
    resolveNativeSessionSource,
    supervisor,
    drainingIdle,
    send,
  };
}

const paths = ["configureAndQueue", "resumeOrDeliver"] as const;

describe("moving an idle session off a draining provider host", () => {
  it.each(
    paths.flatMap((path) =>
      (["claude", "antigravity"] as const).map((name) => [path, name] as const),
    ),
  )(
    "%s relaunches an idle %s worker on the active host",
    async (path, name) => {
      const f = fixture({ provider: name });
      const old = await f.drainingIdle("session", {
        model: "sonnet",
        providerName: name,
      });

      const moved = await f.send[path]("continue");

      expect(moved).toBeDefined();
      expect(moved).not.toBe(old);
      expect(f.supervisor.getProcessForSession("session")).toBe(moved);
      expect(f.supervisor.getProcess(old.id)).toBeUndefined();
      expect(old.hasUnverifiedProviderOwnership).toBe(false);
      expect([...f.live]).toEqual([["session", "r-new"]]);
      // The worker's own configuration moves with it.
      expect(f.starts[1]).toMatchObject({
        resumeSessionId: "session",
        model: "sonnet",
        permissionMode: "acceptEdits",
        globalInstructions: "be brief",
      });
      expect(f.queues[0]!.depth).toBe(0);
    },
  );

  it.each(paths)(
    "%s serializes a second message behind the stop and relaunch",
    async (path) => {
      const stopping = Promise.withResolvers<void>();
      const f = fixture({
        session: () => ({
          isProcessAlive: () => f.live.get("session") === "base",
          abort: async () => {
            await stopping.promise;
            f.live.delete("session");
            hosts.sessions.delete("session");
          },
        }),
      });
      const old = await f.drainingIdle();
      const first = f.send[path]("first");
      await vi.waitFor(() =>
        expect(old.hasUnverifiedProviderOwnership).toBe(true),
      );
      const second = f.send.configureAndQueue("second");
      const third = f.send.resumeOrDeliver("third");
      // A route that already holds the old worker cannot queue onto it.
      expect(old.queueMessage({ text: "stray" }).success).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(f.startSession).toHaveBeenCalledTimes(1);

      stopping.resolve();
      const delivered = await Promise.all([first, second, third]);
      expect(new Set(delivered).size).toBe(1);
      expect(delivered[0]).not.toBe(old);
      expect(f.startSession).toHaveBeenCalledTimes(2);
      expect(f.queues[0]!.depth).toBe(0);
    },
  );

  it.each(paths)(
    "%s starts nothing when the old worker's stop cannot be verified",
    async (path) => {
      let stuck = true;
      const f = fixture({
        session: () => ({
          isProcessAlive: () => stuck,
          abort: async () => {
            if (stuck) throw new Error("process group survived");
          },
        }),
      });
      const old = await f.drainingIdle();
      await expect(f.send[path]("continue")).rejects.toThrow("survived");
      expect(f.supervisor.getProcessForSession("session")).toBe(old);
      expect(old.hasUnverifiedProviderOwnership).toBe(true);
      await expect(f.send.resumeOrDeliver("again")).rejects.toThrow(/teardown/);
      expect(f.startSession).toHaveBeenCalledTimes(1);
      stuck = false;
    },
  );

  it("reports a relaunch that lost its slot as queued, not failed", async () => {
    const f = fixture({ maxWorkers: 1 });
    const old = await f.drainingIdle();
    // A creation takes the slot between the stop and the relaunch.
    const intruder = await fixture().drainingIdle("intruder");
    const abort = old.abort.bind(old);
    const processes = Reflect.get(f.supervisor, "processes") as Map<
      string,
      Process
    >;
    vi.spyOn(old, "abort").mockImplementation(async () => {
      const result = await abort();
      Object.defineProperty(intruder, "state", {
        value: { type: "in-turn" },
      });
      processes.set("intruder", intruder);
      return result;
    });
    const sent = await f.supervisor.queueMessageToSession(
      "session",
      projectPath,
      { text: "continue" },
      undefined,
      settings,
    );
    expect(sent).toEqual({ success: true, restarted: true });
    expect(f.supervisor.getQueueInfo()).toMatchObject([
      { type: "resume-session", sessionId: "session" },
    ]);
    processes.delete("intruder");
  });

  // The request names the project a session is filed under, not its worktree.
  it.each([true, false])(
    "checks the folder a worktree worker runs in (still there: %s)",
    async (exists) => {
      const f = fixture();
      const filedUnder = join(projectPath, "main");
      await mkdir(filedUnder);
      const worktree = join(projectPath, "worktree");
      await mkdir(worktree);
      hosts.active = "base";
      const old = await f.supervisor.reactivateSession(worktree, "session");
      await vi.waitFor(() => expect(old.state.type).toBe("idle"));
      hosts.active = "r-new";
      await rm(exists ? filedUnder : worktree, { recursive: true });

      const sent = await f.supervisor.queueMessageToSession(
        "session",
        filedUnder,
        { text: "continue" },
        undefined,
        settings,
      );
      if (!sent.success) throw new Error(sent.error);
      expect(sent.process === old).toBe(!exists);
      expect(f.starts.map((start) => start.cwd)).toEqual(
        exists ? [worktree, worktree] : [worktree],
      );
    },
  );

  it("leaves a draining worker in place when the session is only reactivated", async () => {
    const f = fixture();
    const old = await f.drainingIdle();
    expect(await f.supervisor.reactivateSession(projectPath, "session")).toBe(
      old,
    );
    expect(f.startSession).toHaveBeenCalledTimes(1);
  });

  it.each<[string, (f: ReturnType<typeof fixture>, old: Process) => unknown]>([
    ["the active host is unreachable", () => (hosts.status = new Error("x"))],
    ["the active host is retired", () => (hosts.status = { retired: true })],
    ["the active host is outdated", () => (hosts.status = { features: [] })],
    ["the session already runs there", () => (hosts.active = "base")],
    [
      "the native source is missing",
      (f) => f.resolveNativeSessionSource.mockRejectedValue(new Error("gone")),
    ],
    [
      "the native source is another session's",
      (f) =>
        f.resolveNativeSessionSource.mockResolvedValue(
          native("other") as never,
        ),
    ],
    [
      "the provider is no longer installed",
      (f) => Object.assign(f.provider, { isInstalled: async () => false }),
    ],
    ["a turn is active", (_, old) => old.queueMessage({ text: "busy" })],
    [
      "input is deferred",
      (_, old) =>
        old.deferMessage(
          { text: "later", metadata: { deliveryIntent: "patient" } },
          { promoteIfReady: false },
        ),
    ],
  ])("delivers to the draining worker when %s", async (_, arrange) => {
    const f = fixture();
    const old = await f.drainingIdle();
    arrange(f, old);
    expect(await f.send.configureAndQueue("continue")).toBe(old);
    expect(old.isTerminated).toBe(false);
    expect(f.startSession).toHaveBeenCalledTimes(1);
  });

  it("delivers to the draining worker when the provider retains work", async () => {
    const f = fixture({
      session: () => ({
        getProviderRetention: () => ({
          retained: true,
          reasons: ["background-task"],
        }),
      }),
    });
    const old = await f.drainingIdle();
    expect(await f.send.resumeOrDeliver("continue")).toBe(old);
    expect(f.startSession).toHaveBeenCalledTimes(1);
  });

  it("delivers to the draining worker for Codex, whose terminals never retain", async () => {
    const f = fixture({ provider: "codex" });
    const old = await f.drainingIdle();
    expect(await f.send.configureAndQueue("continue")).toBe(old);
    expect(f.startSession).toHaveBeenCalledTimes(1);
  });

  it("never stops a worker whose relaunch would lack memory", async () => {
    vi.stubEnv("YEP_PROVIDER_MEMORY_LIMIT_MIB", "1");
    const f = fixture();
    const old = await f.drainingIdle();
    expect(await f.send.configureAndQueue("continue")).toBe(old);
    expect(f.startSession).toHaveBeenCalledTimes(1);
  });

  describe("eligibility of one turn", () => {
    /** One transition over a real idle process, with the relaunch observed. */
    async function transition(
      overrides: Partial<DrainingHostTransitionOptions> = {},
      message: UserMessage = { text: "continue" },
      requested: ModelSettings | undefined = settings,
    ) {
      const f = fixture();
      const process = await f.drainingIdle();
      const abort = vi.spyOn(process, "abort");
      const relaunch = vi.fn(async () => "relaunched");
      const moved = await new DrainingHostTransition({
        processes: new Map([[process.id, process]]),
        maxWorkers: 0,
        queue: { isEmpty: true },
        activation: Reflect.get(f.supervisor, "activationCoordinator"),
        metadata: undefined,
        resolveProvider: () => f.provider,
        resolveNativeSessionSource: f.resolveNativeSessionSource,
        router: undefined,
        unregisterProcess: () => {},
        ...overrides,
      }).migrate({ process, projectPath, message, requested }, relaunch);
      expect(abort).toHaveBeenCalledTimes(moved ? 1 : 0);
      expect(relaunch).toHaveBeenCalledTimes(moved ? 1 : 0);
      return Boolean(moved);
    }
    /** Only what the transition reads about a session's stored records. */
    const metadata = (
      attempt?: { state: string; delivery: string },
      extra: { intent?: boolean; scope?: string; router?: boolean } = {},
    ) =>
      ({
        getMetadata: () => (extra.router ? { routerBinding: {} } : undefined),
        identities: {
          resolveYa: (id: string) => ({
            native: {
              id,
              family: "claude",
              storageScope: extra.scope ?? "scope",
            },
          }),
        },
        creations: {
          getForSession: () =>
            attempt && {
              attempt,
              request: extra.intent ? { intent: {} } : {},
            },
          assertCurrent: () => ({ attempt }),
        },
      }) as unknown as SessionMetadataService;

    it("moves a plain turn, and a full pool's own slot", async () => {
      expect(await transition()).toBe(true);
      expect(await transition({ maxWorkers: 1 })).toBe(true);
    });

    it("keeps the slot for a launch already waiting for it", async () => {
      expect(
        await transition({ maxWorkers: 1, queue: { isEmpty: false } }),
      ).toBe(false);
    });

    it.each([
      ["an uncertain creation", { state: "uncertain", delivery: "admitted" }],
      ["unconfirmed input", { state: "bound", delivery: "admitted" }],
    ])("never stops the only owner of %s", async (_, attempt) => {
      expect(await transition({ metadata: metadata(attempt) })).toBe(false);
    });

    it("moves a creation once its input is consumed or it is a prepared copy", async () => {
      const bound = (delivery: string, intent = false) =>
        transition({
          metadata: metadata({ state: "bound", delivery }, { intent }),
        });
      expect(await bound("consumed")).toBe(true);
      expect(await bound("not-admitted", true)).toBe(true);
    });

    it("requires the stored native address, not just the same id", async () => {
      expect(
        await transition({ metadata: metadata(undefined, { scope: "moved" }) }),
      ).toBe(false);
    });

    it("requires a routed session's account to be reachable", async () => {
      const routed = metadata(undefined, { router: true });
      expect(await transition({ metadata: routed })).toBe(false);
      const validateSessionSettings = vi.fn(async () => {});
      expect(
        await transition({
          metadata: routed,
          router: { validateSessionSettings },
        }),
      ).toBe(true);
      validateSessionSettings.mockRejectedValue(new Error("offline"));
      expect(
        await transition({
          metadata: routed,
          router: { validateSessionSettings },
        }),
      ).toBe(false);
    });

    it("leaves commands, compact-first and settings-free turns to the worker", async () => {
      expect(await transition({}, { text: "/compact" })).toBe(false);
      expect(
        await transition({}, undefined, {
          ...settings,
          resumeMode: "compact-first",
        }),
      ).toBe(false);
      const f = fixture();
      const old = await f.drainingIdle();
      expect(
        await f.supervisor.resumeSession("session", projectPath, {
          text: "wake",
          automaticSource: "wake",
        }),
      ).toBe(old);
    });

    it("yields to a question that arrives during the preflight", async () => {
      const f = fixture();
      const old = await f.drainingIdle();
      const resolving = Promise.withResolvers<never>();
      f.resolveNativeSessionSource.mockReturnValue(resolving.promise);
      const sent = f.send.configureAndQueue("continue");
      await vi.waitFor(() =>
        expect(f.resolveNativeSessionSource).toHaveBeenCalled(),
      );
      void old
        .handleToolApproval("Bash", { command: "ls" }, {
          signal: new AbortController().signal,
        } as Parameters<Process["handleToolApproval"]>[2])
        .catch(() => {});
      expect(old.state.type).toBe("waiting-input");
      resolving.resolve(native("session") as never);
      expect(await sent).toBe(old);
      expect(f.startSession).toHaveBeenCalledTimes(1);
    });
  });
});
