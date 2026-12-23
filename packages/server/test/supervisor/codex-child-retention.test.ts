import { afterEach, describe, expect, it } from "vitest";
import { apiSessionState } from "../../src/core-api/owned-sessions.js";
import { CodexProviderWorkTracker } from "../../src/sdk/providers/codex-provider-work.js";
import type { UserMessage } from "../../src/sdk/types.js";
import { sessionProviderPhaseFromProcess } from "../../src/sessions/session-provider-phase.js";
import { sessionActivityFromProcess } from "../../src/sessions/session-runtime-overlay.js";
import { Supervisor } from "../../src/supervisor/Supervisor.js";
import {
  createControllableIterator,
  MessageQueue,
  waitFor,
} from "../process.test-support.js";
import {
  failed,
  ROOT,
  spawned,
  succeeded,
} from "../support/codex-subagent-frames.js";
import { controlledProvider } from "../support/scripted-provider.js";

const instances: Supervisor[] = [];
afterEach(async () => {
  for (const s of instances.splice(0)) {
    s.stopBackgroundTasks();
    for (const p of s.getAllProcesses()) await p.abort();
  }
});

/** A Codex session whose first turn launched `probe` and then ended. */
async function endedTurnWithChild(idleTimeoutMs = 60_000) {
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
        getProviderRetention: () => tracker.readSnapshot(),
      };
    },
  });
  Object.assign(provider, { name: "codex" });
  const s = new Supervisor({ provider, idleTimeoutMs });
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
  observe(...spawned("probe"));
  await endTurn();
  return { process, supervisor: s, nextInput, observe, endTurn };
}

const queued = (
  text: string,
  deliveryIntent: "patient" | "deferred",
): UserMessage => ({ text, tempId: text, metadata: { deliveryIntent } });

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

  it("completes a pending /done before the input behind it", async () => {
    const f = await endedTurnWithChild();
    const done = f.process.queueYaCommand("done");
    f.process.deferMessage(queued("when-done", "patient"));
    f.observe(...succeeded("probe"));
    expect(
      f.process.getDeferredQueueSummary().map((entry) => entry.tempId),
    ).toContain("when-done");
    expect(f.process.state.type).toBe("idle");

    f.process.beginPendingYaCommandCompletion("done");
    f.process.completePendingYaCommand(done.tempId);
    expect(await f.nextInput()).toContain("when-done");
  });

  it("is not reaped until the child ends, and then waits out a new idle grace", async () => {
    const f = await endedTurnWithChild(150);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(f.supervisor.getAllProcesses()).toEqual([f.process]);
    const releasedAt = Date.now();
    f.observe(...succeeded("probe"));
    await waitFor(() => expect(f.supervisor.getAllProcesses()).toEqual([]));
    expect(Date.now() - releasedAt).toBeGreaterThanOrEqual(140);
  });
});
