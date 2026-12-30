import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMessageQueue } from "../src/sdk/messageQueue.js";
import { HostedMessageQueue } from "../src/sdk/providers/hosted-message-queue.js";
import type { UserMessage } from "../src/sdk/types.js";
import {
  MessageQueue,
  Process,
  createControllableIterator,
  waitFor,
} from "./process.test-support.js";
import type {
  AgentProvider,
  SDKMessage,
  UrlProjectId,
} from "./process.test-support.js";

const RESULT = { type: "result" } as SDKMessage;
const STATUS = { type: "system", subtype: "status" } as SDKMessage;

/** Only Codex reports the start of a turn. */
const RUNNING = {
  type: "system",
  subtype: "session_state_changed",
  state: "running",
} as SDKMessage;

/** A provider in a turn that answers each steer when the test says so. */
function startTurn(
  options: {
    provider?: AgentProvider["name"];
    /** Claude: a steer goes into the queue that also feeds new turns. */
    steerUsesMessageQueue?: boolean;
    interruptFn?: () => Promise<boolean>;
    hostedQueue?: AgentMessageQueue;
  } = {},
) {
  const { provider: name = "codex", steerUsesMessageQueue } = options;
  const provider = createControllableIterator();
  const queue = new MessageQueue();
  const taken = queue[Symbol.asyncIterator]();
  const answers: ((accepted: boolean | Error) => void)[] = [];
  const process = new Process(provider.iterator, {
    projectPath: "/test",
    projectId: "proj-1" as UrlProjectId,
    sessionId: "sess-1",
    provider: name,
    idleTimeoutMs: 1_000_000,
    queue: options.hostedQueue ?? queue,
    steerUsesMessageQueue,
    interruptFn: options.interruptFn,
    steerFn: (message) => {
      if (steerUsesMessageQueue) queue.push(message);
      return new Promise<boolean>((resolve, reject) => {
        answers.push((accepted) =>
          accepted instanceof Error ? reject(accepted) : resolve(accepted),
        );
      });
    },
  });
  const states: string[] = [];
  process.subscribe((event) => {
    if (event.type === "state-change") states.push(event.state.type);
  });
  return {
    process,
    queue,
    states,
    answer: (accepted: boolean | Error) => answers.shift()!(accepted),
    send: (text: string) =>
      process.queueMessage({
        text,
        tempId: text,
        metadata: { deliveryIntent: "steer" },
      }),
    /** Delivers a message and waits until the process has read it. */
    async emit(message: SDKMessage) {
      provider.push(message);
      const marker = `marker-${Math.random()}`;
      provider.push({
        type: "system",
        subtype: "status",
        uuid: marker,
      } as SDKMessage);
      await waitFor(() =>
        expect(process.getMessageHistory().map(({ uuid }) => uuid)).toContain(
          marker,
        ),
      );
    },
    /** The provider takes its next input, echoes it and starts its turn. */
    async takeInput(): Promise<unknown> {
      const { value } = await taken.next();
      provider.push({
        type: "user",
        uuid: value!.uuid,
        message: value!.message,
      } as SDKMessage);
      await this.emit(name === "codex" ? RUNNING : STATUS);
      return value!.message?.content;
    },
    finish: provider.finish,
  };
}

describe("a turn that ends around a steer", () => {
  let turn: ReturnType<typeof startTurn>;
  afterEach(async () => {
    turn.finish();
    await turn.process.abort();
  });

  it.each([
    ["refused", false],
    ["failed", new Error("connection lost")],
  ])(
    "stays in turn for a steer %s after the turn ended",
    async (_name, answer) => {
      turn = startTurn();
      turn.send("next");
      await turn.emit(RESULT);
      expect(turn.states).not.toContain("idle");

      turn.answer(answer);
      expect(await turn.takeInput()).toBe("next");
      expect(turn.states).not.toContain("idle");
      expect(turn.process.state.type).toBe("in-turn");

      await turn.emit(RESULT);
      expect(turn.states).toEqual(["idle"]);
    },
  );

  it("stays in turn for a steer refused before the turn ended", async () => {
    turn = startTurn();
    turn.send("next");
    turn.answer(false);
    await waitFor(() => expect(turn.process.queueDepth).toBe(1));
    await turn.emit(RESULT);
    expect(turn.states).toEqual([]);

    await turn.takeInput();
    await turn.emit(RESULT);
    expect(turn.states).toEqual(["idle"]);
  });

  it("goes idle once a steer the ended turn took is answered", async () => {
    turn = startTurn();
    turn.send("taken");
    await turn.emit(RESULT);
    turn.answer(true);
    await waitFor(() => expect(turn.states).toEqual(["idle"]));
  });

  it("goes idle when the refused steer is cancelled", async () => {
    turn = startTurn();
    turn.send("next");
    await turn.emit(RESULT);
    turn.answer(false);
    await waitFor(() => expect(turn.process.queueDepth).toBe(1));
    expect(await turn.process.cancelUnconfirmedSteerMessage("next")).toBe(true);
    expect(turn.states).toEqual(["idle"]);
  });

  it.each<[AgentProvider["name"], string]>([
    ["codex", "after"],
    ["codex", "before"],
    ["pi", "after"],
    ["pi", "before"],
  ])(
    "keeps a new %s turn when an older steer is answered %s it starts",
    async (provider, order) => {
      turn = startTurn({ provider });
      turn.send("slow");
      await turn.emit(RESULT);
      turn.process.queueMessage({ text: "own turn" }, { allowSteer: false });
      if (order === "after") await turn.takeInput();
      turn.answer(true);
      await turn.emit(STATUS);
      if (order === "before") await turn.takeInput();
      expect(turn.states).toEqual([]);
      expect(turn.process.state.type).toBe("in-turn");

      await turn.emit(RESULT);
      expect(turn.states).toEqual(["idle"]);
    },
  );

  it("still ends the turn when the provider reports the steer it took", async () => {
    turn = startTurn({ provider: "pi" });
    turn.send("taken");
    await turn.emit(RESULT);
    const { uuid } = turn.process.getMessageHistory()[0]!;
    turn.queue.acknowledgeNativeSteer({ text: "taken", uuid });
    turn.answer(true);
    await waitFor(() => expect(turn.states).toEqual(["idle"]));
  });

  it.each(["after", "before"])(
    "stays in turn for a queued steer answered %s it is read",
    async (order) => {
      turn = startTurn({ provider: "claude", steerUsesMessageQueue: true });
      turn.send("next");
      await turn.emit(RESULT);
      if (order === "after") await turn.takeInput();
      turn.answer(true);
      await turn.emit(STATUS);
      if (order === "before") await turn.takeInput();
      expect(turn.states).toEqual([]);
      expect(turn.process.state.type).toBe("in-turn");

      await turn.emit(RESULT);
      expect(turn.states).toEqual(["idle"]);
    },
  );

  it("goes idle after a queued steer that the ended turn read", async () => {
    turn = startTurn({ provider: "claude", steerUsesMessageQueue: true });
    turn.send("taken");
    await turn.takeInput();
    await turn.emit(RESULT);
    turn.answer(true);
    await waitFor(() => expect(turn.states).toEqual(["idle"]));
  });

  it("stays in turn when a hosted queue's old depth hides the steer", async () => {
    const queue = new HostedMessageQueue(
      0,
      () => {},
      async <T>() => [] as T,
    );
    turn = startTurn({ hostedQueue: queue });
    turn.send("next");
    turn.answer(false);
    await waitFor(() => expect(queue.depth).toBe(1));
    // The worker sent this before the refused steer reached it.
    queue.updateDepth(0);
    await turn.emit(RESULT);
    expect(turn.states).toEqual([]);

    queue.notifyYielded([turn.process.getMessageHistory()[0]!.uuid!]);
    await turn.emit(RUNNING);
    await turn.emit(RESULT);
    expect(turn.states).toEqual(["idle"]);
  });

  it.each<[string, UserMessage]>([
    [
      "/compact",
      { text: "/compact", queuedCompact: { command: "compact", argument: "" } },
    ],
    ["an effort turn", { text: "hard", metadata: { turnEffort: "slow" } }],
  ])(
    "runs the refused steer after an interrupt with %s queued",
    async (_name, deferred) => {
      turn = startTurn({
        provider: "pi",
        interruptFn: async () => {
          await turn.emit(RESULT);
          return true;
        },
      });
      turn.send("next");
      turn.answer(false);
      await waitFor(() => expect(turn.process.queueDepth).toBe(1));
      turn.process.deferMessage(deferred);

      expect(await turn.process.interrupt()).toBe(true);
      expect(turn.process.queueDepth).toBe(1);
      expect(await turn.takeInput()).toContain("next");
      expect(turn.states).not.toContain("idle");
      expect(turn.process.state.type).toBe("in-turn");
    },
  );

  it("keeps the turn an interrupt starts when an older steer is answered", async () => {
    turn = startTurn({
      provider: "pi",
      interruptFn: async () => {
        await turn.emit(RESULT);
        return true;
      },
    });
    turn.send("next");
    turn.answer(false);
    await waitFor(() => expect(turn.process.queueDepth).toBe(1));
    turn.send("slow");
    await turn.process.interrupt();
    await turn.takeInput();
    turn.answer(true);
    await turn.emit(STATUS);
    expect(turn.states).toEqual([]);

    await turn.emit(RESULT);
    expect(turn.states).toEqual(["idle"]);
  });

  it("does not wait for a refused steer that was drained", async () => {
    turn = startTurn();
    turn.send("moved");
    turn.answer(false);
    await waitFor(() => expect(turn.process.queueDepth).toBe(1));
    expect(await turn.process.drainPendingUserMessages()).toHaveLength(1);
    await turn.emit(RESULT);
    expect(turn.states).toEqual(["idle"]);
  });

  it.each([
    ["refused", false],
    ["failed", new Error("connection lost")],
  ])(
    "goes idle and keeps a %s steer that cannot be queued either",
    async (_name, answer) => {
      turn = startTurn();
      const push = vi.spyOn(turn.queue, "push").mockImplementation(() => {
        throw new Error("queue closed");
      });
      turn.send("kept");
      await turn.emit(RESULT);
      turn.answer(answer);
      await waitFor(() => expect(turn.states).toEqual(["idle"]));
      // Once as the refused steer, once as the queue's next turn.
      expect(push).toHaveBeenCalledTimes(2);
      expect(
        turn.process.getDeferredQueueSummary().map(({ content }) => content),
      ).toEqual(["kept"]);
    },
  );

  it("neither queues a lost steer nor goes idle during a server reload", async () => {
    turn = startTurn();
    const push = vi.spyOn(turn.queue, "push");
    turn.send("late");
    await turn.emit(RESULT);
    const detached = turn.process.detachForServerReload();
    turn.answer(new Error("controller detached"));
    await new Promise(setImmediate);
    expect(push).not.toHaveBeenCalled();
    expect(turn.states).toEqual([]);
    turn.finish();
    await detached;
  });

  it("goes idle when the provider stream ends with a steer unanswered", async () => {
    turn = startTurn();
    turn.send("lost");
    turn.finish();
    await waitFor(() => expect(turn.states).toContain("idle"));
  });
});
