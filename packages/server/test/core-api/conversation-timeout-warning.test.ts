import { afterEach, expect, it, vi } from "vitest";
import {
  CONVERSATION_REQUEST_MS,
  createConversationFollow,
  createConversationRead,
} from "../../src/core-api/conversation.js";
import { AGENT_CATALOG_TIMEOUT_MS } from "../../src/agent-api/controller-protocol.js";
import { SCOPE_WAIT_MS } from "../../src/core-api/session-scope.js";
import { ConversationSubscriptions } from "../../src/conversation/conversation-subscriptions.js";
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
  await vi.advanceTimersByTimeAsync(7_999);
  expect(warnings.all()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await stalled;
  expect(warnings.all()).toEqual([
    {
      event: "conversation_unavailable",
      reason: "acquisition_timeout",
      sessionId: "session-1",
      deadlineMs: 8000,
      follow: false,
      anchored: true,
      maxMessages: 100,
      compactions: 2,
    },
  ]);
  expect(release.mock.calls).toEqual([["expired"]]);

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

/** A session whose history takes `readMs` to read, as on a loaded host. */
function slowSession(readMs: number) {
  const read = vi.fn(async () => {
    await new Promise((done) => setTimeout(done, readMs));
    return {
      sessionId: "session-1",
      messages: [
        { type: "user", uuid: "u", content: "Question" },
        {
          type: "assistant",
          uuid: "a",
          content: [{ type: "text", text: "Answer" }],
        },
      ],
      activity: "idle" as const,
      pendingRequests: [],
      sourceCoverage: { complete: true, earlierOutsideScope: "no" as const },
    };
  });
  const subscriptions = new ConversationSubscriptions(async () => ({
    read,
    close() {},
  }));
  return { read, subscriptions };
}

it("answers a read that takes longer than four seconds", async () => {
  vi.useFakeTimers();
  const { subscriptions } = slowSession(6_000);
  const result = createConversationRead(subscriptions)("session-1", {});
  await vi.advanceTimersByTimeAsync(6_000);
  expect((await result).coverage.completeForRequest).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("answers the retry of a read that took longer than one request", async () => {
  vi.useFakeTimers();
  const warnings = captureWarnings();
  const { read, subscriptions } = slowSession(12_000);
  const request = createConversationRead(subscriptions);
  const first = expect(request("session-1", {})).rejects.toMatchObject({
    code: "conversation_unavailable",
    message: expect.stringContaining("ask again"),
  });
  await vi.advanceTimersByTimeAsync(CONVERSATION_REQUEST_MS);
  await first;
  const second = request("session-1", {});
  await vi.advanceTimersByTimeAsync(4_000);
  expect((await second).messages).toHaveLength(2);
  expect(read).toHaveBeenCalledOnce();
  expect(warnings.all()).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps a slow first view and its wait within one request", async () => {
  vi.useFakeTimers();
  const { subscriptions } = slowSession(6_000);
  const follow = createConversationFollow(subscriptions, "server");
  const initial = follow("session-1", {});
  await vi.advanceTimersByTimeAsync(6_000);
  const waiting = follow("session-1", { after: (await initial).cursor });
  let done = false;
  void waiting.then(() => {
    done = true;
  });
  await vi.advanceTimersByTimeAsync(CONVERSATION_REQUEST_MS - 1);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await waiting).toMatchObject({ changed: false, conversation: null });
});

it("answers before the controller bridge gives up", () => {
  for (const wait of [CONVERSATION_REQUEST_MS, SCOPE_WAIT_MS])
    expect(wait).toBeLessThan(AGENT_CATALOG_TIMEOUT_MS);
});
