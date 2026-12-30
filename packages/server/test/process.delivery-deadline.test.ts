import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HostedMessageQueue } from "../src/sdk/providers/hosted-message-queue.js";
import type { UserMessage } from "../src/sdk/types.js";
import {
  CONCAT_SEPARATOR,
  MessageQueue,
  Process,
  createControllableIterator,
  withSessionQueuePersistence,
} from "./process.test-support.js";
import type { SDKMessage, UrlProjectId } from "./process.test-support.js";

const MINUTE = 60_000;
let turn: ReturnType<typeof startTurn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(async () => {
  turn.finish();
  await turn.process.abort();
  vi.useRealTimers();
});

type TurnOptions = Partial<ConstructorParameters<typeof Process>[1]> & {
  joinWindowSeconds?: number;
  steers?: boolean;
};

/** Steer a message from the boss at once, as a v0 steer does. */
function steer(text: string) {
  turn.process.queueMessageInSenderOrder({
    text,
    tempId: text,
    metadata: {
      deliveryIntent: "steer",
      sourceSessionId: "boss",
      origin: "coordination",
    },
  });
}

/** A provider in a turn that steers natively, as Codex does. */
function startTurn({
  joinWindowSeconds = 0,
  steers = true,
  ...options
}: TurnOptions = {}) {
  const provider = createControllableIterator();
  const queue = new MessageQueue();
  const steered: string[] = [];
  const process = new Process(provider.iterator, {
    projectPath: "/test",
    projectId: "proj-1" as UrlProjectId,
    sessionId: "sess-1",
    provider: "codex",
    idleTimeoutMs: 10 * 60 * MINUTE,
    queue,
    deferredDelivery: {
      joinWindowSeconds,
      composeAnchors: false,
      turnTimestamps: "off",
    },
    runProviderCommandFn: async () => ({ handled: true }),
    steerFn: steers
      ? async ({ text }) => {
          steered.push(text);
          return true;
        }
      : undefined,
    ...options,
  });
  return {
    process,
    queue,
    steered,
    finish: provider.finish,
    waiting: () =>
      process.getDeferredQueueSummary().map(({ content }) => content),
    async emit(message: SDKMessage) {
      provider.push(message);
      await vi.advanceTimersByTimeAsync(0);
    },
    /** Queue input from another session, or from the user without a sender. */
    add(
      text: string,
      {
        from,
        after,
        ...message
      }: Partial<UserMessage> & { from?: string; after?: number } = {},
    ) {
      process.deferMessage({
        text,
        tempId: text,
        ...message,
        metadata: {
          deliveryIntent: "deferred",
          ...(from ? { sourceSessionId: from, origin: "coordination" } : {}),
          ...(after === undefined
            ? {}
            : {
                deliveryDeadlineAt: new Date(Date.now() + after).toISOString(),
              }),
          ...message.metadata,
        },
      });
    },
  };
}

it.each([
  [0, ["when done, one", "two", "three"]],
  [5, [["when done, one", "two", "three"].join(`\n\n${CONCAT_SEPARATOR}\n\n`)]],
])(
  "steers overdue input after its sender's earlier input, join window %s",
  async (joinWindowSeconds, expected) => {
    turn = startTurn({ joinWindowSeconds });
    turn.add("when done, one", {
      from: "boss",
      metadata: { deliveryIntent: "patient" },
    });
    turn.add("the user's");
    turn.add("two", { from: "boss" });
    turn.add("three", { from: "boss", after: MINUTE });
    turn.add("four", { from: "boss" });

    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    expect(turn.steered).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(turn.steered).toEqual(expected);
    expect(turn.waiting()).toEqual(["the user's", "four"]);
    expect(turn.queue.depth).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("delivers at the turn's end when that comes before the deadline", async () => {
  turn = startTurn();
  turn.add("one", { from: "boss", after: MINUTE });
  await turn.emit({ type: "result" });
  expect(turn.queue.drain().map(({ text }) => text)).toEqual(["one"]);
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(turn.steered).toEqual([]);
});

it("keeps overdue input queued and cancellable where the provider cannot steer", async () => {
  turn = startTurn({ steers: false });
  turn.add("one", { from: "boss", after: MINUTE });
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(turn.queue.depth).toBe(0);
  expect(turn.process.cancelDeferredMessage("one")).toBe(true);
});

it("never passes a compaction due at the turn's end, and does not poll for it", async () => {
  turn = startTurn();
  turn.add("/compact", { queuedCompact: { argument: "" } } as never);
  turn.add("one", { from: "boss", after: MINUTE });
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(turn.steered).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  // Cancelling the compaction frees it within the same turn.
  turn.process.cancelDeferredMessage("/compact");
  await vi.advanceTimersByTimeAsync(1000);
  expect(turn.steered).toEqual(["one"]);
});

it("waits for an approval, which does not restart the turn's clock", async () => {
  turn = startTurn();
  const startedAt = turn.process.turnStartedAt;
  expect(startedAt).toBeInstanceOf(Date);
  turn.add("one", { from: "boss", after: MINUTE });
  const approval = turn.process.handleToolApproval(
    "Bash",
    { command: "ls" },
    { signal: new AbortController().signal },
  );
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(turn.process.state.type).toBe("waiting-input");
  expect(turn.steered).toEqual([]);
  const { id } = turn.process.getPendingInputRequest()!;
  turn.process.respondToInput(id, "approve");
  await approval;
  await vi.advanceTimersByTimeAsync(1000);
  expect(turn.steered).toEqual(["one"]);
  expect(turn.process.turnStartedAt).toEqual(startedAt);
  await turn.emit({ type: "result" });
  expect(turn.process.turnStartedAt).toBeNull();
});

/** A provider whose turn answers each steer when the test says so. */
function answeredByHand(options: TurnOptions = {}) {
  const answers: ((accepted: boolean) => void)[] = [];
  const offered: string[] = [];
  turn = startTurn({
    ...options,
    steerFn: ({ text }) => {
      offered.push(text);
      return new Promise((resolve) => answers.push(resolve));
    },
  });
  return {
    offered,
    async answer(accepted: boolean) {
      answers.shift()!(accepted);
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

it("offers one steer at a time, and none past a refused one", async () => {
  const { offered, answer } = answeredByHand();
  for (const text of ["one", "two", "three"])
    turn.add(text, { from: "boss", after: MINUTE });
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(offered).toEqual(["one"]);
  expect(turn.waiting()).toEqual(["two", "three"]);
  await answer(true);
  expect(offered).toEqual(["one", "two"]);
  await answer(false);
  steer("four");
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(offered).toEqual(["one", "two"]);
  expect(turn.waiting()).toEqual(["three", "four"]);
  // The next turn takes the refused steer, so the rest can follow it there.
  const taken = await turn.queue.generator().next();
  expect(taken.value?.message.content).toBe("two");
  await vi.advanceTimersByTimeAsync(1000);
  expect(offered).toEqual(["one", "two", "three"]);
  await answer(true);
  expect(offered).toEqual(["one", "two", "three", "four"]);
});

it("keeps a patient message durable until the turn answers for it", async () => {
  await withSessionQueuePersistence(async ({ service, projectId }) => {
    const { answer } = answeredByHand({
      projectId,
      sessionQueuePersistenceService: service,
    });
    turn.add("one", { from: "boss", after: MINUTE });
    turn.add("two", {
      from: "boss",
      after: MINUTE,
      metadata: { deliveryIntent: "patient" },
    });
    await vi.advanceTimersByTimeAsync(MINUTE);
    await turn.process.waitForPatientQueuePersistenceIdle();
    const durable = async () => {
      await turn.process.waitForPatientQueuePersistenceIdle();
      return service.list().map(({ message }) => message.text);
    };
    expect(await durable()).toEqual(["two"]);
    await answer(true);
    expect(turn.waiting()).toEqual([]);
    expect(await durable()).toEqual(["two"]);
    expect(turn.process.unansweredQueueIds).toEqual([service.list()[0]!.id]);
    await answer(true);
    expect(await durable()).toEqual([]);
  });
});

it("queues input again when neither the turn nor the provider's queue takes it", async () => {
  const queue = new MessageQueue();
  const { offered, answer } = answeredByHand({ queue });
  turn.add("one", { from: "boss", after: MINUTE });
  await vi.advanceTimersByTimeAsync(MINUTE);
  vi.spyOn(queue, "push").mockImplementationOnce(() => {
    throw new Error("The worker is unreachable");
  });
  expect(turn.waiting()).toEqual([]);
  await answer(false);
  expect(offered).toEqual(["one"]);
  expect(turn.waiting()).toEqual(["one"]);
});

/** A hosted worker that refuses "one", first as a steer and then as input. */
async function refusedByWorker(beforeRefusal = async () => {}) {
  const pushes: UserMessage[] = [];
  const queue = new HostedMessageQueue(
    0,
    (event) => {
      const { type, message } = event as { type: string; message: UserMessage };
      if (type === "queuePush") pushes.push(message);
    },
    async () => {
      throw new Error("Unexpected call to the worker");
    },
  );
  const pushed = () => pushes.map(({ text }) => text);
  const { offered, answer } = answeredByHand({ queue });
  turn.add("one", { from: "boss", after: MINUTE });
  await vi.advanceTimersByTimeAsync(MINUTE);
  steer("two");
  await beforeRefusal();
  await answer(false);
  expect(pushed()).toEqual(["one"]);
  queue.rejectPendingPush(pushes[0]!.uuid!, "refused");
  await vi.advanceTimersByTimeAsync(1000);
  return { offered, pushed };
}

it("waits before steering input a worker refused, and holds what follows it", async () => {
  const { offered } = await refusedByWorker();
  expect(offered).toEqual(["one"]);
  expect(turn.waiting()).toEqual(["one", "two"]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(offered).toEqual(["one", "one"]);
});

it("restores input a worker refused before the held turn end releases the next", async () => {
  const { offered, pushed } = await refusedByWorker(() =>
    turn.emit({ type: "result" }),
  );
  expect(pushed()).toEqual(["one", "one"]);
  // The next turn began with "one", so "two" can follow it there.
  expect(offered).toEqual(["one", "two"]);
});

it("never passes another sender's patient compaction that is due at the turn's end", async () => {
  turn = startTurn();
  turn.add("/compact", {
    from: "other",
    queuedCompact: { argument: "" },
    metadata: { deliveryIntent: "patient" },
  } as never);
  turn.add("one", { from: "boss", after: 1000 });
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(turn.steered).toEqual([]);
});

it("offers input once when a subscriber sends more in reply to its echo", async () => {
  turn = startTurn();
  turn.add("one", { from: "boss", after: 1000 });
  let replied = false;
  turn.process.subscribe((event) => {
    if (event.type !== "message" || replied) return;
    replied = true;
    steer("two");
  });
  await vi.advanceTimersByTimeAsync(2000);
  expect(turn.steered).toEqual(["one", "two"]);
});

it("keeps held steers apart at the turn's end without a batch window", async () => {
  turn = startTurn({ steers: false });
  turn.add("one", { from: "boss" });
  steer("two");
  steer("three");
  const delivered: string[][] = [];
  for (let i = 0; i < 3; i++) {
    await turn.emit({ type: "result" });
    delivered.push(turn.queue.drain().map(({ text }) => text));
  }
  expect(delivered).toEqual([["one"], ["two"], ["three"]]);
});

it("steers a held steer after its sender's patient input when a compaction is cancelled", async () => {
  turn = startTurn();
  turn.add("one", { from: "boss", metadata: { deliveryIntent: "patient" } });
  turn.add("/compact", { queuedCompact: { argument: "" } } as never);
  steer("two");
  expect(turn.steered).toEqual([]);
  turn.process.cancelDeferredMessage("/compact");
  await vi.advanceTimersByTimeAsync(0);
  expect(turn.steered).toEqual(["one", "two"]);
});

it("keeps a steer behind its sender's patient input when the turn ends first", async () => {
  turn = startTurn({ steers: false, provider: "claude" });
  turn.add("the user's", { metadata: { deliveryIntent: "patient" } });
  turn.add("one", { from: "boss", metadata: { deliveryIntent: "patient" } });
  steer("two");
  await turn.emit({ type: "result" });
  expect(turn.queue.drain().map(({ text }) => text)).toEqual(["one"]);
  expect(turn.waiting()).toEqual(["the user's", "two"]);
});

it("starts one turn with the sender's earlier input when the session is at rest", async () => {
  turn = startTurn({ provider: "claude" });
  await turn.emit({ type: "result" });
  turn.add("one", { from: "boss", metadata: { deliveryIntent: "patient" } });
  steer("two");
  await vi.advanceTimersByTimeAsync(0);
  expect(turn.queue.drain().map(({ text }) => text)).toEqual(["one"]);
  expect(turn.steered).toEqual(["two"]);
  expect(turn.waiting()).toEqual([]);
});

it("never sends an entry twice when a subscriber cancels the steer it announces", async () => {
  turn = startTurn();
  turn.add("one", { from: "boss" });
  turn.process.subscribe((event) => {
    if (
      event.type === "deferred-queue" &&
      event.reason === "queued" &&
      event.tempId === "two"
    )
      turn.process.cancelDeferredMessage("two");
  });
  steer("two");
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(turn.steered).toEqual([]);
  expect(turn.waiting()).toEqual(["one"]);
});

it("joins only input composed within the batch window", async () => {
  turn = startTurn({ joinWindowSeconds: 5 });
  turn.add("one", { from: "boss" });
  await vi.advanceTimersByTimeAsync(20 * MINUTE);
  turn.add("two", { from: "boss", after: 1000 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(turn.steered).toEqual(["one", "two"]);
});

it("steers overdue input despite constant queue changes", async () => {
  turn = startTurn();
  turn.add("one", { from: "boss", after: 1 });
  for (let i = 0; i < 5; i++) {
    await vi.advanceTimersByTimeAsync(100);
    turn.add(`other ${i}`, { from: "other" });
  }
  expect(turn.steered).toEqual(["one"]);
});

it("steers input that came due while the session's settings were changing", async () => {
  let applied = () => {};
  turn = startTurn({
    setModelFn: () => new Promise<void>((resolve) => (applied = resolve)),
    setEffortFn: async () => {},
  });
  const change = turn.process.setModelAndEffort({
    model: "next",
    requestedModel: "next",
  });
  // A steer sent at once waits for the same release.
  steer("one");
  turn.add("two", { from: "other", after: 1000 });
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(turn.steered).toEqual([]);
  applied();
  await change;
  await vi.advanceTimersByTimeAsync(1000);
  expect(turn.steered).toEqual(["one", "two"]);
});
