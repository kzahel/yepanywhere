import { afterEach, expect, it, vi } from "vitest";
import {
  createConversationFollow,
  createConversationRead,
} from "../../src/core-api/conversation.js";
import type { ConversationSubscriptions } from "../../src/experimental/conversation-subscriptions.js";
import { captureWarnings } from "../utils/warnings.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("warns only when history was not acquired by its deadline", async () => {
  vi.useFakeTimers();
  const warnings = captureWarnings();
  const release = vi.fn();
  let close: (() => void) | undefined;
  const subscriptions = {
    subscribe: (_request: unknown, _id: string, sink: { close(): void }) => {
      close = () => sink.close();
      return release;
    },
  } as unknown as ConversationSubscriptions;
  const read = createConversationRead(subscriptions);

  const stalled = expect(
    read("session-1", { maxMessages: "500", anchorMessageId: "secret-anchor" }),
  ).rejects.toMatchObject({ code: "conversation_unavailable", status: 503 });
  await vi.advanceTimersByTimeAsync(3_999);
  expect(warnings.all()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await stalled;
  expect(warnings.all()).toEqual([
    {
      event: "conversation_unavailable",
      reason: "acquisition_timeout",
      sessionId: "session-1",
      deadlineMs: 4000,
      follow: false,
      anchored: true,
      maxMessages: 100,
      compactions: 2,
    },
  ]);
  expect(release).toHaveBeenCalledOnce();

  // The same 503 from a source that closed is not a timeout.
  warnings.clear();
  const closed = expect(read("session-1", {})).rejects.toMatchObject({
    code: "conversation_unavailable",
  });
  close!();
  await closed;
  // Nor is a caller that left first.
  const caller = new AbortController();
  const left = expect(
    createConversationFollow(subscriptions, "server")(
      "session-1",
      {},
      caller.signal,
    ),
  ).rejects.toThrow("left");
  caller.abort(new Error("left"));
  await left;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(warnings.all()).toEqual([]);
});
