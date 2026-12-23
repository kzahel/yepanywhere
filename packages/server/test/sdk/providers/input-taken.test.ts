import { expect, it, vi } from "vitest";
import { inputTakenNotice } from "../../../src/sdk/input-taken.js";
import { createLiveEventState } from "../../../src/sdk/providers/codex-live-event-conversion.js";
import { consumeCodexTurn } from "../../../src/sdk/providers/codex-turn-consumer.js";
import { HostedMessageQueue } from "../../../src/sdk/providers/hosted-message-queue.js";
import { ProviderSessionOwner } from "../../../src/sdk/providers/provider-session-owner.js";
import type { SDKMessage } from "../../../src/sdk/types.js";
import {
  createControllableIterator,
  MessageQueue,
} from "../../process.test-support.js";

it("keeps an input notice out of a Codex error's public trace", async () => {
  const turn = { id: "turn", status: "inProgress", items: [], error: null };
  const error = { message: "Broken", codexErrorInfo: "other" };
  const params = { threadId: "thread", turnId: "turn" };
  const notifications = [
    {
      method: "item/completed",
      params: {
        ...params,
        item: { type: "userMessage", id: "item", clientId: "s1", content: [] },
      },
    },
    { method: "error", params: { ...params, error, willRetry: false } },
    {
      method: "turn/completed",
      params: {
        threadId: "thread",
        turn: { ...turn, status: "failed", error },
      },
    },
  ];
  const consumed = consumeCodexTurn(
    {
      appServer: { getNotificationReceipt: () => null },
      reader: { read: async () => notifications.shift() },
      options: {},
      signal: new AbortController().signal,
      sessionId: "session",
      runtimeState: {
        threadId: "thread",
        activeToolCallIds: new Set(),
        backgroundToolCallIds: new Set(),
      },
      failureTrace: { recentNotifications: [] },
      usageByTurnId: new Map(),
      liveEventState: createLiveEventState(),
      observeCommands: async () => null,
      logRawNotification: () => {},
      overloadRetryWait: async () => false,
    } as never,
    turn as never,
    0,
  );
  const messages: SDKMessage[] = [];
  for await (const message of consumed) messages.push(message);
  // `Process` still gets the notice, ahead of the error.
  expect(messages.map(({ subtype, type }) => subtype ?? type)).toEqual(
    expect.arrayContaining(["input_taken", "error"]),
  );
  const failed = messages.filter(({ type }) => type === "error");
  expect(failed).not.toHaveLength(0);
  expect(JSON.stringify(failed)).not.toContain("input_taken");
});

it("tells a reattaching server that the provider reports taking inputs", async () => {
  const native = createControllableIterator();
  const owner = new ProviderSessionOwner({ runtimeId: "reports" });
  await owner.start(async () => ({
    session: {
      iterator: native.iterator,
      queue: new MessageQueue(),
      abort: () => native.finish(),
    },
  }));
  const attach = (id: string, events: unknown[] = []) =>
    owner.attach(id, id, (message) => events.push(message));
  const queue = new HostedMessageQueue(
    0,
    () => {},
    async () => undefined as never,
  );
  const events: unknown[] = [];
  queue.applyAttached({ ...attach("first", events) });
  expect(queue.reportsTakenInputs).toBe(false);
  owner.begin();
  native.push(inputTakenNotice("native", ["p1"]));
  await vi.waitFor(() =>
    expect(JSON.stringify(events)).toContain("input_taken"),
  );
  // Acknowledged, so the next server never sees the notice itself.
  await owner.handleControllerRequest("first", {
    type: "ack",
    sequence: 1,
  });
  owner.detach("first");
  const replayed: unknown[] = [];
  queue.applyAttached({ ...attach("second", replayed) });
  expect(JSON.stringify(replayed)).not.toContain("input_taken");
  expect(queue.reportsTakenInputs).toBe(true);
  native.finish();
});
