import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiSessionState } from "../../src/core-api/owned-sessions.js";
import { CodexProviderWorkTracker } from "../../src/sdk/providers/codex-provider-work.js";
import { reviveRetention } from "../../src/sdk/providers/hosted-provider-snapshots.js";
import type { UserMessage } from "../../src/sdk/types.js";
import {
  providerChildPageStatus,
  withRowChildStatuses,
} from "../../src/sessions/provider-child-status.js";
import { sessionProviderPhaseFromProcess } from "../../src/sessions/session-provider-phase.js";
import { sessionActivityFromProcess } from "../../src/sessions/session-runtime-overlay.js";
import { Supervisor } from "../../src/supervisor/Supervisor.js";
import { type BusEvent, EventBus } from "../../src/watcher/EventBus.js";
import {
  createControllableIterator,
  MessageQueue,
} from "../process.test-support.js";
import {
  activity,
  failed,
  ROOT,
  spawned,
  status,
  succeeded,
  turnCompleted,
  turnStarted,
} from "../support/codex-subagent-frames.js";
import { controlledProvider } from "../support/scripted-provider.js";

/** Polls in real time, or advances the fake clock when one is installed. */
const waitFor = (assertion: () => void) =>
  vi.waitFor(assertion, { interval: 5 });

const instances: Supervisor[] = [];
afterEach(async () => {
  for (const s of instances.splice(0)) {
    s.stopBackgroundTasks();
    for (const p of s.getAllProcesses()) await p.abort();
  }
  vi.useRealTimers();
});

/** A Codex session whose first turn launched `probe` and then ended. */
async function endedTurnWithChild(
  idleTimeoutMs = 60_000,
  launched = spawned("probe"),
) {
  const c = createControllableIterator();
  const queue = new MessageQueue();
  let tracker!: CodexProviderWorkTracker;
  const provider = controlledProvider({
    startSession: async (options) => {
      tracker = new CodexProviderWorkTracker(
        () => options.onProviderRetentionChange?.(),
        async () => null,
      );
      c.push({ type: "system", subtype: "init", session_id: ROOT });
      return {
        iterator: c.iterator,
        queue,
        abort: () => c.finish(),
        getProviderRetention: () => tracker.getSnapshot(),
      };
    },
  });
  Object.assign(provider, { name: "codex" });
  const eventBus = new EventBus();
  const events: BusEvent["type"][] = [];
  eventBus.subscribe((event) => events.push(event.type));
  const s = new Supervisor({ provider, idleTimeoutMs, eventBus });
  instances.push(s);
  const process = await s.startSession("/tmp/test", { text: "launch" });
  if ("queued" in process || "error" in process)
    throw new Error("expected a started process");

  const inputs = queue[Symbol.asyncIterator]();
  /** The text of the next turn Codex receives. */
  const nextInput = async () => {
    const { value } = await inputs.next();
    return JSON.stringify(value?.message.content);
  };
  const observe = (...frames: Parameters<typeof tracker.observe>[0][]) => {
    for (const frame of frames) tracker.observe(frame, ROOT);
  };
  const endTurn = async () => {
    c.push({ type: "result", session_id: ROOT });
    await waitFor(() => expect(process.state.type).toBe("idle"));
  };
  expect(await nextInput()).toContain("launch");
  observe(...launched);
  await endTurn();

  /** What each server projection says about a child, given a stale page. */
  const child = (id: string) => {
    const updatedAt = "2026-12-23T00:00:00.000Z";
    const [row] = withRowChildStatuses(
      [
        {
          id: process.sessionId,
          providerChildren: [
            { id, parentSessionId: ROOT, updatedAt },
          ] as ProviderChildSessionSummary[],
        },
      ],
      s,
    );
    const { status, settled } = row!.providerChildren[0]!;
    const { providerRetention } = process.getLivenessSnapshot();
    const listed = (states = providerRetention?.subagents) =>
      states?.find((state) => state.id === id)?.status;
    // A provider-host backend reads the same record as JSON.
    const hosted = reviveRetention(
      JSON.parse(JSON.stringify(process.getProviderRetentionSnapshot())),
    );
    expect(listed(hosted.subagents)).toBe(listed());
    // The work list names a child exactly while its state says running.
    expect(
      providerRetention?.backgroundWork?.some((work) => work.id === id) ??
        false,
    ).toBe(listed() === "running");
    return {
      row: settled ? "settled" : status,
      live: listed(),
      page: providerChildPageStatus(
        {
          id,
          status: "running",
          statusFromTranscript: true,
          messages: [{ timestamp: updatedAt }],
        },
        { process, isExternal: false },
      ),
    };
  };
  return {
    process,
    supervisor: s,
    nextInput,
    observe,
    endTurn,
    child,
    events,
    replaceAppServer: () => tracker.reset(),
  };
}

const queued = (
  text: string,
  deliveryIntent: "patient" | "deferred",
): UserMessage => ({
  text,
  tempId: text,
  metadata: { deliveryIntent },
});

describe("a Codex session whose turn ended while a child runs", () => {
  it("reads as background work on every surface until the child ends", async () => {
    const f = await endedTurnWithChild();
    expect(sessionActivityFromProcess(f.process)).toBe("in-turn");
    expect(sessionProviderPhaseFromProcess(f.process)).toMatchObject({
      phase: "background",
      work: [{ kind: "subagent", label: "probe" }],
    });
    expect(apiSessionState(f.process)).toBe("background");
    expect(f.process.getLivenessSnapshot().derivedStatus).toBe(
      "verified-waiting-provider",
    );

    f.observe(...failed("probe"));
    expect(sessionActivityFromProcess(f.process)).toBeUndefined();
    expect(sessionProviderPhaseFromProcess(f.process)).toBeUndefined();
    expect(apiSessionState(f.process)).toBe("idle");
    expect(f.process.getLivenessSnapshot().derivedStatus).toBe("verified-idle");
  });

  it("holds patient input for the child while sends and regular queues proceed", async () => {
    const f = await endedTurnWithChild();
    const promoteIfReady = true;
    expect(
      f.process.deferMessage(queued("when-done", "patient"), {
        promoteIfReady,
      }),
    ).toMatchObject({ deferred: true });

    // A send starts a turn at once, and leaves the patient entry queued.
    expect(f.process.queueMessage({ text: "send-now" }).success).toBe(true);
    expect(await f.nextInput()).toContain("send-now");
    f.process.deferMessage(queued("next-turn", "deferred"));
    await waitFor(() => expect(f.process.state.type).toBe("in-turn"));

    // The turn end delivers the regular entry past the patient one.
    f.endTurn().catch(() => {});
    expect(await f.nextInput()).toContain("next-turn");
    await f.endTurn();
    expect(
      f.process.getDeferredQueueSummary().map((entry) => entry.tempId),
    ).toEqual(["when-done"]);

    // The child fails, which nothing on the parent's thread reports.
    f.observe(...failed("probe"));
    expect(await f.nextInput()).toContain("when-done");
    expect(f.process.getDeferredQueueSummary()).toEqual([]);
    expect(f.process.state.type).toBe("in-turn");
  });

  it("delivers patient input at the turn end when the child ended during it", async () => {
    const f = await endedTurnWithChild();
    f.process.deferMessage(queued("when-done", "patient"));
    f.process.queueMessage({ text: "send-now" });
    expect(await f.nextInput()).toContain("send-now");
    f.observe(...succeeded("probe"));
    expect(f.process.getDeferredQueueSummary()).toHaveLength(1);
    f.endTurn().catch(() => {});
    expect(await f.nextInput()).toContain("when-done");
  });

  it("holds patient input while a pending /done completes at the release", async () => {
    const f = await endedTurnWithChild();
    f.process.queueYaCommand("done");
    f.process.deferMessage(queued("when-done", "patient"));
    f.observe(...succeeded("probe"));
    expect(
      f.process.getDeferredQueueSummary().map((entry) => entry.tempId),
    ).toContain("when-done");
    expect(f.process.state.type).toBe("idle");
    // What happens to it after /done is
    // gaps/codex-patient-input-ignores-done-pause.md.
  });

  it("is not reaped until the child ends, and then waits out a new idle grace", async () => {
    vi.useFakeTimers();
    const f = await endedTurnWithChild(150);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.supervisor.getAllProcesses()).toEqual([f.process]);
    f.observe(...succeeded("probe"));
    await vi.advanceTimersByTimeAsync(149);
    expect(f.supervisor.getAllProcesses()).toEqual([f.process]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.supervisor.getAllProcesses()).toEqual([]);
  });
});

describe("a Codex child's status in the server's projections", () => {
  type Fixture = Awaited<ReturnType<typeof endedTurnWithChild>>;
  const said = (status: string) => ({
    row: status,
    live: status,
    page: status,
  });
  const unsaid = { row: "settled", live: "settled", page: "interrupted" };
  const interrupted = [
    ...activity("interrupted", "probe"),
    status("probe", "idle"),
    turnCompleted("probe", "probe-turn-1", "interrupted"),
  ];
  const closed = [{ method: "thread/closed", params: { threadId: "probe" } }];

  it.each([
    [
      "succeeds",
      said("completed"),
      (f: Fixture) => f.observe(...succeeded("probe")),
    ],
    ["fails", said("failed"), (f: Fixture) => f.observe(...failed("probe"))],
    [
      "is interrupted",
      said("interrupted"),
      (f: Fixture) => f.observe(...interrupted),
    ],
    ["has its thread closed", unsaid, (f: Fixture) => f.observe(...closed)],
    ["loses its app-server", unsaid, (f: Fixture) => f.replaceAppServer()],
  ])(
    "outlives the parent's turn as running, then %s",
    async (_name, end, act) => {
      const f = await endedTurnWithChild();
      expect(f.process.state.type).toBe("idle");
      expect(f.child("probe")).toEqual(said("running"));

      f.events.length = 0;
      act(f);
      expect(f.child("probe")).toEqual(end);
      expect(f.process.isRetainingProviderWork()).toBe(false);
      // One announcement, however many frames the ending took.
      expect(
        f.events.filter((type) => type === "session-provider-phase-changed"),
      ).toHaveLength(1);
    },
  );

  it("follows a second run past stale news of the first", async () => {
    const f = await endedTurnWithChild();
    f.observe(...succeeded("probe"));
    f.observe(status("probe", "active"));
    expect(f.child("probe")).toEqual(said("running"));
    f.observe(...activity("completed", "probe", { turn: "probe-turn-1" }));
    f.observe(turnStarted("probe", "probe-turn-2"));
    f.observe(...activity("interacted", "probe"));
    expect(f.child("probe")).toEqual(said("running"));
    f.observe(...failed("probe", "probe-turn-2"));
    expect(f.child("probe")).toEqual(said("failed"));
  });

  it("does no release work when it first learns of a child that already ended", async () => {
    const f = await endedTurnWithChild(undefined, []);
    f.events.length = 0;
    const [named, namedDone, ...own] = spawned("probe");
    f.observe(...own, ...failed("probe"), named!, namedDone!);
    expect(f.child("probe")).toEqual(said("failed"));
    expect(f.events).toEqual(["session-provider-phase-changed"]);
  });

  it("announces one child's end while another still retains the session", async () => {
    const f = await endedTurnWithChild();
    f.observe(...spawned("other"));
    f.events.length = 0;
    f.observe(...failed("probe"));
    expect(f.child("probe")).toEqual(said("failed"));
    expect(f.child("other")).toEqual(said("running"));
    // Rows and pages refresh; nothing that follows retention runs.
    expect(f.events).toEqual(["session-provider-phase-changed"]);
  });
});
