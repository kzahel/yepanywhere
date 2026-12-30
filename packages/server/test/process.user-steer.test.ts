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
      // Most cases here are about joined steers, which a setting turns on.
      combineSteered: true,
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

it("sends steered messages separately, in order, when they are not combined", async () => {
  const settings = {
    joinWindowSeconds: 15,
    composerSteerTakes: "all" as const,
    // Unset, as in a server with no saved settings.
    combineSteered: undefined,
  };
  turn = startTurn("claude", settings);
  turn.boss("one");
  turn.queueOwn("two", { deliveryIntent: "patient" });
  turn.send("mine");
  turn.boss("three");
  turn.boss("four");
  turn.process.steerQueuedMessagesThrough("four");
  expect(turn.waiting()).toEqual([]);
  expect(
    turn.queue
      .drain()
      .map(({ text, metadata }) => [text, metadata?.sourceSessionId]),
  ).toEqual([
    ["one", "boss"],
    ["two", undefined],
    ["mine", undefined],
    ["three", "boss"],
    ["four", "boss"],
  ]);
  turn.finish();
  await turn.process.abort();

  // A provider that answers each steer gets the next one after each answer.
  turn = startTurn("codex", settings);
  turn.boss("one");
  turn.boss("two");
  turn.send("mine");
  expect(turn.waiting()).toEqual(["two", "mine"]);
  await turn.answer();
  expect(turn.waiting()).toEqual(["mine"]);
  // The turn ends first: the rest starts the next one.
  await turn.endTurn();
  await turn.answer();
  expect(turn.steered.map(({ text }) => text)).toEqual(["one", "two"]);
  expect(turn.waiting()).toEqual([]);
  expect(turn.queue.drain().map(({ text }) => text)).toEqual(["mine"]);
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

it("leaves the rest of an unread turn in place when one part is cancelled", async () => {
  turn = startTurn("claude", { composerSteerTakes: "all" });
  turn.boss("one");
  turn.queueOwn("when done, two", { deliveryIntent: "patient" });
  turn.send("mine");
  // Later steers neither pass what remains nor make YA forget its parts.
  for (let i = 0; i < 20; i++) turn.queueOwn(`/command${i}`);
  turn.process.steerQueuedMessagesThrough("/command19");
  const echoes: unknown[] = [];
  turn.process.subscribe((event) => {
    if (event.type === "message") echoes.push(event.message.tempIds);
  });

  expect(await turn.process.cancelUnconfirmedSteerMessage("mine")).toBe(true);
  expect(echoes).toEqual([["one", "when done, two"]]);
  expect(await turn.process.cancelUnconfirmedSteerMessage("one")).toBe(true);
  expect(turn.waiting()).toEqual([]);
  const left = turn.queue.drain();
  expect(left.map(({ text }) => text).slice(0, 2)).toEqual([
    "two",
    "/command0",
  ]);
  expect(left).toHaveLength(21);
});

it("keeps the API ids of what is left of a turn", async () => {
  turn = startTurn("claude", { joinWindowSeconds: 15 });
  const cancelled: string[] = [];
  turn.process.observeApiInputCancelled((id) => cancelled.push(id));
  for (const id of ["a", "b"])
    turn.queueOwn(
      id,
      { origin: "coordination", sourceSessionId: "boss", apiSubmissionId: id },
      { uuid: id },
    );
  await turn.endTurn();
  expect(await turn.process.cancelUnconfirmedSteerMessage("a")).toBe(true);
  expect(cancelled).toEqual(["a"]);
  expect(turn.process.hasAcceptedApiInput("b")).toBe(true);
  // The next turn still has what it needs to begin.
  await turn.queue[Symbol.asyncIterator]().next();
  expect(turn.process.hasConsumedApiInput("b")).toBe(true);
  expect(turn.process.hasConsumedApiInput("a")).toBe(false);
});

it.each(["none", "regular"] as const)(
  "sends a second composer steer after an unanswered first, taking %s",
  async (composerSteerTakes) => {
    turn = startTurn("codex", { composerSteerTakes });
    turn.send("first");
    turn.send("second");
    expect(turn.steered.map(({ text }) => text)).toEqual(["first"]);
    expect(turn.waiting()).toEqual(["second"]);
    await turn.answer();
    expect(turn.steered.map(({ text }) => text)).toEqual(["first", "second"]);
  },
);

it("steers during an approval once the turn goes on", async () => {
  turn = startTurn("codex", {}, { permissionMode: "default" });
  const approval = turn.process.handleToolApproval(
    "Bash",
    { command: "ls" },
    { signal: new AbortController().signal },
  );
  turn.boss("one");
  turn.process.steerQueuedMessagesThrough("one");
  turn.send("mine");
  expect(turn.queue.depth).toBe(0);
  turn.process.respondToInput(
    turn.process.getPendingInputRequest()!.id,
    "approve",
  );
  await approval;
  await vi.advanceTimersByTimeAsync(1000);
  expect(turn.queue.depth).toBe(0);
  expect(turn.steered.map(({ text }) => text)).toEqual([joined("one", "mine")]);
});

it("keeps a send freed from a compaction behind an unanswered steer", async () => {
  turn = startTurn("codex");
  turn.boss("one");
  turn.queueOwn(
    "/compact",
    {},
    { queuedCompact: { command: "compact", argument: "" } },
  );
  turn.queueOwn("held send", { deliveryIntent: "steer" });
  turn.process.steerQueuedMessagesThrough("one");
  turn.process.cancelDeferredMessage("/compact");
  expect(turn.steered.map(({ text }) => text)).toEqual(["one"]);
  await turn.answer();
  expect(turn.steered.map(({ text }) => text)).toEqual(["one", "held send"]);
});

it("treats patient text without its prefix wherever it goes", async () => {
  turn = startTurn("codex");
  turn.boss("one");
  turn.queueOwn("when done, /review", { deliveryIntent: "patient" });
  turn.process.steerQueuedMessagesThrough("when done, /review");
  expect(turn.steered.map(({ text }) => text)).toEqual(["one"]);
  // The turn ends without taking either, so each begins a turn of its own.
  await turn.endTurn();
  await turn.answer(false);
  const input = turn.queue[Symbol.asyncIterator]();
  expect((await input.next()).value?.message.content).toBe("one");
  await turn.endTurn();
  expect((await input.next()).value?.message.content).toBe("/review");
});

it("keeps durable copies until the provider reads a refused steer", async () => {
  await withSessionQueuePersistence(async ({ service }) => {
    const saved = async () => {
      await turn.process.waitForPatientQueuePersistenceIdle();
      return service.listSession("sess-1").map(({ message }) => message.text);
    };
    turn = startTurn("codex", {}, { sessionQueuePersistenceService: service });
    turn.queueOwn("patient", { deliveryIntent: "patient" });
    turn.queueOwn("/review");
    turn.process.steerQueuedMessagesThrough("/review");
    // The worker takes neither the steer nor its fallback.
    vi.spyOn(turn.queue, "push").mockImplementationOnce(() => {
      throw new Error("Worker refused");
    });
    await turn.answer(false);
    expect(await saved()).toEqual(["patient"]);
    expect(turn.waiting()).toEqual(["patient", "/review"]);
    expect(turn.steered).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(31_000);
    expect(turn.steered).toHaveLength(2);
    await turn.answer(false);
    expect(turn.queue.depth).toBe(1);
    expect(await saved()).toEqual(["patient"]);
    await turn.queue[Symbol.asyncIterator]().next();
    expect(await saved()).toEqual([]);
  });
});

it("keeps the shown order of a card's steer that has to wait", async () => {
  turn = startTurn("codex");
  turn.send("unanswered");
  turn.boss("regular");
  turn.process.deferMessage(
    {
      text: "resumed",
      tempId: "resumed",
      metadata: { deliveryIntent: "patient" },
    },
    { timestamp: "2001-01-01T00:00:00Z" },
  );
  turn.process.steerQueuedMessagesThrough("regular");
  await turn.answer();
  expect(turn.steered.map(({ text }) => text)).toEqual([
    "unanswered",
    joined("resumed", "regular"),
  ]);
});

it.each(["card", "composer"])("steers in the order shown (%s)", (from) => {
  turn = startTurn("claude", { composerSteerTakes: "all" });
  turn.boss("regular");
  turn.process.deferMessage(
    {
      text: "resumed",
      tempId: "resumed",
      metadata: { deliveryIntent: "patient" },
    },
    { timestamp: "2001-01-01T00:00:00Z" },
  );
  if (from === "card") turn.process.steerQueuedMessagesThrough("regular");
  else turn.send("mine");
  expect(turn.queue.drain().map(({ text }) => text)).toEqual([
    joined("resumed", "regular", ...(from === "card" ? [] : ["mine"])),
  ]);
});

it.each([true, false])(
  "credits the user, not a session that names no id (boss: %s)",
  (boss) => {
    turn = startTurn("claude");
    if (boss) turn.boss("boss");
    turn.queueOwn("owner");
    turn.queueOwn("peer", { origin: "coordination" });
    turn.process.steerQueuedMessagesThrough("peer");
    expect(turn.queue.drain()).toMatchObject([
      { tempId: "owner", metadata: { origin: "user" } },
    ]);
  },
);

it("does not keep a send that it reports as failed", () => {
  turn = startTurn("claude", { composerSteerTakes: "regular" });
  turn.boss("one");
  vi.spyOn(
    (
      turn.process as unknown as {
        delivery: { queuePreparedMessage: () => unknown };
      }
    ).delivery,
    "queuePreparedMessage",
  ).mockImplementationOnce(() => {
    throw new Error("Worker disconnected");
  });
  expect(turn.send("mine")).toEqual({
    success: false,
    error: "Worker disconnected",
  });
  expect(turn.waiting()).toEqual(["one"]);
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
