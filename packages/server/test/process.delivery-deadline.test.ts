import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UserMessage } from "../src/sdk/types.js";
import {
  CONCAT_SEPARATOR,
  MessageQueue,
  Process,
  createControllableIterator,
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

/** A provider in a turn that steers natively, as Codex does. */
function startTurn(
  options: {
    joinWindowSeconds?: number;
    steers?: boolean;
    steerFn?: (message: UserMessage) => Promise<boolean>;
  } = {},
) {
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
      joinWindowSeconds: options.joinWindowSeconds ?? 0,
      composeAnchors: false,
      turnTimestamps: "off",
    },
    runProviderCommandFn: async () => ({ handled: true }),
    steerFn:
      options.steers === false
        ? undefined
        : (options.steerFn ??
          (async ({ text }) => {
            steered.push(text);
            return true;
          })),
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

it("offers overlapping steers in order, and queues those behind a refusal", async () => {
  const answers: ((accepted: boolean) => void)[] = [];
  const offered: string[] = [];
  turn = startTurn({
    steerFn: ({ text }) => {
      offered.push(text);
      return new Promise((resolve) => answers.push(resolve));
    },
  });
  for (const text of ["one", "two", "three"])
    turn.add(text, { from: "boss", after: MINUTE });
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(offered).toEqual(["one"]);
  answers.shift()!(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(offered).toEqual(["one", "two"]);
  answers.shift()!(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(offered).toEqual(["one", "two"]);
  expect(turn.queue.drain().map(({ text }) => text)).toEqual(["two", "three"]);
});
