import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UserMessage } from "../src/sdk/types.js";
import {
  CONCAT_SEPARATOR,
  MessageQueue,
  Process,
  createControllableIterator,
  withSessionQueuePersistence,
} from "./process.test-support.js";
import type { UrlProjectId } from "./process.test-support.js";

type ProcessOptions = ConstructorParameters<typeof Process>[1];

let turn: ReturnType<typeof startTurn>;
const joined = (...texts: string[]) =>
  texts.join(`\n\n${CONCAT_SEPARATOR}\n\n`);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(async () => {
  turn.finish();
  await turn.process.abort();
  vi.useRealTimers();
});

/** A running turn. Claude steers through `queue`; Codex answers each steer. */
function startTurn(
  provider: "claude" | "codex",
  deferredDelivery: ProcessOptions["deferredDelivery"] = {},
  options: Partial<ProcessOptions> = {},
) {
  const iterator = createControllableIterator();
  const queue = new MessageQueue();
  const steered: UserMessage[] = [];
  const answers: ((taken: boolean) => void)[] = [];
  const process = new Process(iterator.iterator, {
    projectPath: "/test",
    projectId: "proj-1" as UrlProjectId,
    sessionId: "sess-1",
    provider,
    idleTimeoutMs: 60 * 60_000,
    queue,
    permissionMode: "bypassPermissions",
    deferredDelivery: {
      joinWindowSeconds: 0,
      composeAnchors: false,
      turnTimestamps: "off",
      ...deferredDelivery,
    },
    runProviderCommandFn: async () => ({ handled: true }),
    steerFn:
      provider === "claude"
        ? async (message) => {
            queue.push(message);
            return true;
          }
        : (message) => {
            steered.push(message);
            return new Promise<boolean>((resolve) => answers.push(resolve));
          },
    steerUsesMessageQueue: provider === "claude",
    ...options,
  });
  const message = (
    text: string,
    metadata: UserMessage["metadata"],
    rest: Partial<UserMessage> = {},
  ): UserMessage => ({
    text,
    tempId: text,
    ...rest,
    metadata: {
      origin: metadata?.sourceSessionId ? "coordination" : "user",
      serverReceivedAt: new Date().toISOString(),
      ...metadata,
    },
  });
  return {
    process,
    queue,
    steered,
    finish: iterator.finish,
    async answer(taken = true) {
      answers.shift()?.(taken);
      await vi.advanceTimersByTimeAsync(0);
    },
    async endTurn() {
      iterator.push({ type: "result", session_id: "sess-1" });
      await vi.advanceTimersByTimeAsync(0);
    },
    waiting: () =>
      process.getDeferredQueueSummary().map(({ content }) => content),
    boss: (text: string, metadata?: UserMessage["metadata"]) =>
      process.deferMessage(
        message(text, {
          deliveryIntent: "deferred",
          sourceSessionId: "boss",
          ...metadata,
        }),
      ),
    queueOwn: (
      text: string,
      metadata?: UserMessage["metadata"],
      rest?: Partial<UserMessage>,
    ) =>
      process.deferMessage(
        message(text, { deliveryIntent: "deferred", ...metadata }, rest),
      ),
    /** Steer from the composer. */
    send: (
      text: string,
      metadata?: UserMessage["metadata"],
      rest?: Partial<UserMessage>,
    ) =>
      process.queueMessage(
        message(text, { deliveryIntent: "steer", ...metadata }, rest),
      ),
  };
}

it("steers a regular card with everything queued before it, as one", () => {
  turn = startTurn("claude");
  turn.boss("one");
  turn.queueOwn("when done, two", { deliveryIntent: "patient" });
  turn.boss("three");
  turn.boss("four");

  expect(turn.process.steerQueuedMessagesThrough("three")).toEqual({
    success: true,
    steered: 3,
  });
  expect(turn.waiting()).toEqual(["four"]);
  expect(turn.queue.drain()).toMatchObject([
    {
      text: joined("one", "two", "three"),
      tempIds: ["one", "when done, two", "three"],
      metadata: { deliveryIntent: "steer" },
    },
  ]);
  expect(turn.process.steerQueuedMessagesThrough("one")).toMatchObject({
    error: "Deferred message not found",
  });
});

it("leaves regular input in place for a patient-only steer", () => {
  turn = startTurn("claude");
  turn.boss("regular");
  turn.queueOwn("patient", { deliveryIntent: "patient" });
  turn.process.steerQueuedMessagesThrough("patient", { patientOnly: true });
  expect(turn.waiting()).toEqual(["regular"]);
  expect(turn.queue.drain()).toMatchObject([{ text: "patient" }]);
});

it("refuses to steer past a queued effort modifier, and keeps the queue", () => {
  turn = startTurn("claude");
  turn.queueOwn("hard", { turnEffort: "slow" });
  turn.boss("after");
  expect(turn.process.steerQueuedMessagesThrough("after").success).toBe(false);
  expect(turn.waiting()).toEqual(["hard", "after"]);
  expect(turn.queue.depth).toBe(0);
});

it("puts regular queued input ahead of a composer steer, as the user's turn", () => {
  turn = startTurn("claude", { composerSteerTakes: "regular" });
  turn.boss("one");
  turn.queueOwn("later", { deliveryIntent: "patient" });
  turn.boss("two");
  expect(turn.send("mine", { steerNow: true })).toMatchObject({
    success: true,
  });

  expect(turn.waiting()).toEqual(["later"]);
  const [delivered, ...rest] = turn.queue.drain();
  expect(rest).toEqual([]);
  expect(delivered).toMatchObject({
    text: joined("one", "two", "mine"),
    tempId: "mine",
    tempIds: ["one", "two", "mine"],
    metadata: { deliveryIntent: "steer", origin: "user", steerNow: true },
  });
  expect(delivered?.metadata?.sourceSessionId).toBeUndefined();
});

it.each([
  [{ composerSteerTakes: "all" as const }, ["later", "one", "mine"], []],
  [{ composerSteerTakes: "none" as const }, ["mine"], ["later", "one"]],
  // Unset, it follows the join window.
  [{ joinWindowSeconds: 0 }, ["mine"], ["later", "one"]],
  [{ joinWindowSeconds: 15 }, ["one", "mine"], ["later"]],
  [
    { joinWindowSeconds: 15, composerSteerTakes: "none" as const },
    ["mine"],
    ["later", "one"],
  ],
])("composer steer under %o", (settings, delivered, waiting) => {
  turn = startTurn("claude", settings);
  turn.queueOwn("later", { deliveryIntent: "patient" });
  turn.boss("one");
  turn.send("mine");
  expect(turn.queue.drain().map(({ text }) => text)).toEqual([
    joined(...delivered),
  ]);
  expect(turn.waiting()).toEqual(waiting);
});

it("does not sweep the queue for a session's steer or a Send that starts a turn", async () => {
  turn = startTurn("claude", { composerSteerTakes: "all" });
  turn.queueOwn("later", { deliveryIntent: "patient" });
  turn.send("from a boss", { sourceSessionId: "boss" });
  const input = turn.queue[Symbol.asyncIterator]();
  expect((await input.next()).value?.message.content).toBe("from a boss");
  await turn.endTurn();
  expect(turn.process.state.type).toBe("idle");
  turn.send("next");
  expect(turn.queue.drain().map(({ text }) => text)).toEqual(["next"]);
  expect(turn.waiting()).toEqual(["later"]);
});

it("keeps what cannot share a turn apart, but in order", () => {
  turn = startTurn("claude", { composerSteerTakes: "regular" });
  turn.boss("one");
  turn.queueOwn("colleague", { sentByUser: "sam" });
  turn.queueOwn("/review", {});
  turn.queueOwn("planned", {}, { mode: "plan" });
  turn.queueOwn("two", {});
  turn.send("mine");
  expect(
    turn.queue
      .drain()
      .map(({ text, mode, metadata }) => [text, mode, metadata?.sentByUser]),
  ).toEqual([
    ["one", "bypassPermissions", undefined],
    ["colleague", "bypassPermissions", "sam"],
    ["/review", "bypassPermissions", undefined],
    ["planned", "plan", undefined],
    [joined("two", "mine"), "bypassPermissions", undefined],
  ]);
});

it("does not take input from behind one that needs its own turn", () => {
  turn = startTurn("claude", { composerSteerTakes: "all" });
  turn.boss("one");
  turn.queueOwn("topic", {
    deliveryIntent: "patient",
    compactAboveContextPercent: 50,
  });
  turn.queueOwn("same topic", { deliveryIntent: "patient" });
  turn.boss("two");
  turn.queueOwn("hard", { turnEffort: "slow" });
  turn.boss("three");
  turn.send("mine");
  expect(turn.queue.drain().map(({ text }) => text)).toEqual([
    joined("one", "two", "mine"),
  ]);
  expect(turn.waiting()).toEqual(["topic", "same topic", "hard", "three"]);
});

it("sends one steer at a time where the turn answers each", async () => {
  turn = startTurn("codex", { composerSteerTakes: "regular" });
  turn.queueOwn("later", { deliveryIntent: "patient" });
  turn.boss("one");
  turn.queueOwn("/skill", {});
  turn.boss("two");
  expect(turn.send("mine")).toMatchObject({ success: true });
  const texts = () => turn.steered.map(({ text }) => text);
  expect(texts()).toEqual(["one"]);
  expect(turn.waiting()).toEqual(["later", "/skill", "two", "mine"]);
  // A later Send cannot pass the ones still waiting.
  turn.send("more");
  expect(texts()).toEqual(["one"]);
  await turn.answer();
  await turn.answer();
  expect(texts()).toEqual(["one", "/skill", joined("two", "mine", "more")]);
  // The patient message was not chosen, so it still waits.
  expect(turn.waiting()).toEqual(["later"]);
});

it("delivers the rest of a user's steer first if the turn ends", async () => {
  turn = startTurn("codex");
  turn.boss("one");
  turn.queueOwn("/skill", { deliveryIntent: "patient" });
  turn.boss("two");
  turn.boss("not chosen");
  turn.process.steerQueuedMessagesThrough("two");
  await turn.endTurn();
  // The provider refuses the steer it was offered: it opens the next turn.
  await turn.answer(false);
  const input = turn.queue[Symbol.asyncIterator]();
  expect((await input.next()).value?.message.content).toBe("one");
  await turn.endTurn();
  expect((await input.next()).value?.message.content).toBe("/skill");
  await turn.endTurn();
  expect((await input.next()).value?.message.content).toBe("two");
  expect(turn.waiting()).toEqual(["not chosen"]);
});

it("starts one turn from a session at rest", async () => {
  turn = startTurn("claude");
  await turn.endTurn();
  turn.queueOwn("one", { deliveryIntent: "patient" });
  turn.queueOwn("two", { deliveryIntent: "patient" });
  turn.process.steerQueuedMessagesThrough("two");
  expect(turn.queue.drain().map(({ text }) => text)).toEqual([
    joined("one", "two"),
  ]);
  expect(turn.process.state.type).toBe("in-turn");
});

it("queues a cancelled steer's other messages again, as they were", async () => {
  await withSessionQueuePersistence(async ({ service }) => {
    turn = startTurn(
      "claude",
      { composerSteerTakes: "all" },
      { sessionQueuePersistenceService: service },
    );
    turn.boss("one");
    turn.queueOwn("when done, two", { deliveryIntent: "patient" });
    turn.boss("behind", { turnEffort: "slow" });
    turn.send("mine");
    expect(turn.waiting()).toEqual(["behind"]);

    expect(turn.process.cancelUnconfirmedSteerMessage("mine")).toBe(true);
    expect(turn.queue.depth).toBe(0);
    expect(turn.waiting()).toEqual(["one", "when done, two", "behind"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(turn.queue.depth).toBe(0);
    await turn.process.waitForPatientQueuePersistenceIdle();
    expect(
      service
        .listSession("sess-1")
        .map(({ message }) => [message.text, message.metadata]),
    ).toEqual([
      [
        "when done, two",
        expect.not.objectContaining({ deliveryDeadlineAt: expect.anything() }),
      ],
    ]);
  });
});

it("still steers the user's words when a session cancels its part", async () => {
  turn = startTurn("claude", { composerSteerTakes: "regular" });
  turn.boss("one");
  turn.boss("two");
  turn.send("mine");
  turn.process.cancelUnconfirmedSteerMessage("one", { keepSteering: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(turn.queue.drain().map(({ text }) => text)).toEqual([
    joined("two", "mine"),
  ]);
  expect(turn.waiting()).toEqual([]);
});

it("keeps the queue as it was when a steer cannot be handed over", () => {
  turn = startTurn("claude", { composerSteerTakes: "regular" });
  turn.queueOwn("when done, two", { deliveryIntent: "patient" });
  turn.boss("one");
  const before = turn.process.getDeferredQueueSummary();
  vi.spyOn(
    (
      turn.process as unknown as {
        delivery: { queuePreparedMessage: () => unknown };
      }
    ).delivery,
    "queuePreparedMessage",
  ).mockReturnValue({ success: false, error: "held" });
  expect(turn.send("mine")).toEqual({ success: false, error: "held" });
  expect(turn.process.steerQueuedMessagesThrough("one")).toEqual({
    success: false,
    error: "held",
  });
  expect(turn.process.getDeferredQueueSummary()).toEqual(before);
});
