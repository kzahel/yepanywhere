// @vitest-environment node
import { describe, expect, it } from "vitest";
import { toUrlProjectId } from "@yep-anywhere/shared";
import type { Message } from "../../types";
import {
  hasEquivalentJsonlMessage,
  reconcileClaudeQueueOperationEchoes,
  reconcileCodexSteerEchoes,
  reconcileLinearMessages,
  reconcileSelfSendUserEchoes,
} from "../linearMessageDedup";
import { mergeJSONLMessages, mergeStreamMessage } from "../mergeMessages";
import { reduceSessionDetailActions } from "../sessionDetail/transcriptReducer";

describe("hasEquivalentJsonlMessage", () => {
  it("requires matching content and close timestamps", () => {
    const existing: Message[] = [
      {
        uuid: "jsonl-1",
        type: "assistant",
        timestamp: "2026-03-09T10:00:00.900Z",
        _source: "jsonl",
        message: { role: "assistant", content: "Done." },
      },
    ];

    expect(
      hasEquivalentJsonlMessage(existing, {
        uuid: "sdk-1",
        type: "assistant",
        timestamp: "2026-03-09T10:00:01.200Z",
        _source: "sdk",
        message: { role: "assistant", content: "Done." },
      }),
    ).toBe(true);

    expect(
      hasEquivalentJsonlMessage(existing, {
        uuid: "sdk-2",
        type: "assistant",
        timestamp: "2026-03-09T10:00:10.200Z",
        _source: "sdk",
        message: { role: "assistant", content: "Done." },
      }),
    ).toBe(false);
  });

  it("uses the same tightened window for replay (no wide reconnect window)", () => {
    const existing: Message[] = [
      {
        uuid: "jsonl-1",
        type: "assistant",
        timestamp: "2026-03-09T10:00:00.000Z",
        _source: "jsonl",
        message: {
          role: "assistant",
          content:
            "There's one small TypeScript widening issue in the new helper.",
        },
      },
    ];

    // Within the tight window: a replay copy still matches its persisted row.
    expect(
      hasEquivalentJsonlMessage(existing, {
        uuid: "sdk-replay-near",
        type: "assistant",
        timestamp: "2026-03-09T10:00:01.500Z",
        _source: "sdk",
        isReplay: true,
        message: {
          role: "assistant",
          content:
            "There's one small TypeScript widening issue in the new helper.",
        },
      }),
    ).toBe(true);

    // Beyond it: no longer matched on content alone. The old 90s window risked
    // false-merging two genuinely distinct identical messages; deterministic id
    // matching now covers wide reconnect gaps instead.
    expect(
      hasEquivalentJsonlMessage(existing, {
        uuid: "sdk-replay-far",
        type: "assistant",
        timestamp: "2026-03-09T10:00:45.000Z",
        _source: "sdk",
        isReplay: true,
        message: {
          role: "assistant",
          content:
            "There's one small TypeScript widening issue in the new helper.",
        },
      }),
    ).toBe(false);
  });

  it("allows the opening user turn to cross the startup persistence gap", () => {
    const existing: Message[] = [
      {
        uuid: "codex-2-2026-06-30T02:01:12.931Z",
        type: "user",
        timestamp: "2026-06-30T02:01:12.931Z",
        _source: "jsonl",
        message: {
          role: "user",
          content:
            "source control seems sticky to the last created session's project?",
        },
      },
    ];

    expect(
      hasEquivalentJsonlMessage(existing, {
        uuid: "optimistic-opening-turn",
        type: "user",
        timestamp: "2026-06-30T02:01:07.884Z",
        _source: "sdk",
        message: {
          role: "user",
          content:
            "source control seems sticky to the last created session's project?",
        },
      }),
    ).toBe(true);
  });

  it("keeps the tight window for repeated user turns after the opener", () => {
    const existing: Message[] = [
      {
        uuid: "first-user",
        type: "user",
        timestamp: "2026-03-09T10:00:00.000Z",
        _source: "jsonl",
        message: { role: "user", content: "Start." },
      },
      {
        uuid: "second-user-jsonl",
        type: "user",
        timestamp: "2026-03-09T10:00:16.000Z",
        _source: "jsonl",
        message: { role: "user", content: "Again." },
      },
    ];

    expect(
      hasEquivalentJsonlMessage(existing, {
        uuid: "second-user-sdk",
        type: "user",
        timestamp: "2026-03-09T10:00:10.000Z",
        _source: "sdk",
        message: { role: "user", content: "Again." },
      }),
    ).toBe(false);
  });
});

describe("reconcileLinearMessages", () => {
  it("merges sdk/jsonl duplicates and prefers jsonl", () => {
    const messages: Message[] = [
      {
        uuid: "sdk-1",
        type: "assistant",
        timestamp: "2026-03-09T10:00:00.500Z",
        _source: "sdk",
        message: { role: "assistant", content: "Committed." },
      },
      {
        uuid: "jsonl-1",
        type: "assistant",
        timestamp: "2026-03-09T10:00:00.800Z",
        _source: "jsonl",
        message: { role: "assistant", content: "Committed." },
      },
    ];

    const result = reconcileLinearMessages(messages);

    expect(result).toHaveLength(1);
    expect(result[0]?._source).toBe("jsonl");
    expect(result[0]?.uuid).toBe("jsonl-1");
    expect(result[0]?.timestamp).toBe("2026-03-09T10:00:00.800Z");
  });

  it("keeps cached numeric Pi rows ahead of resumed live messages and deduplicates replay", () => {
    const historical = {
      uuid: "pi-prompt",
      type: "user",
      timestamp: Date.parse("2026-12-18T13:00:00.000Z"),
      _source: "jsonl",
      message: { role: "user", content: "Check this" },
    } as unknown as Message;
    const durableReply = {
      uuid: "pi-answer",
      type: "assistant",
      timestamp: Date.parse("2026-12-18T13:00:10.000Z"),
      _source: "jsonl",
      message: { role: "assistant", content: "Done." },
    } as unknown as Message;
    const liveReply: Message = {
      ...durableReply,
      uuid: "live-replay",
      timestamp: "2026-12-18T13:00:10.400Z",
      _source: "sdk",
    };
    const resumedPrompt: Message = {
      uuid: "resumed-prompt",
      type: "user",
      timestamp: "2026-12-18T13:01:00.000Z",
      _source: "sdk",
      message: { role: "user", content: "Check another example" },
    };

    expect(
      hasEquivalentJsonlMessage([historical, durableReply], liveReply),
    ).toBe(true);
    const result = reconcileLinearMessages([
      historical,
      durableReply,
      liveReply,
      resumedPrompt,
    ]);
    expect(result.map((message) => message.uuid)).toEqual([
      "pi-prompt",
      "pi-answer",
      "resumed-prompt",
    ]);
    expect(result[1]?._source).toBe("jsonl");
  });

  it("merges a first user turn across new-session startup delay", () => {
    const messages: Message[] = [
      {
        uuid: "optimistic-opening-turn",
        type: "user",
        timestamp: "2026-06-30T02:01:07.884Z",
        _source: "sdk",
        message: {
          role: "user",
          content:
            "source control seems sticky to the last created session's project?",
        },
      },
      {
        uuid: "codex-2-2026-06-30T02:01:12.931Z",
        type: "user",
        timestamp: "2026-06-30T02:01:12.931Z",
        _source: "jsonl",
        message: {
          role: "user",
          content:
            "source control seems sticky to the last created session's project?",
        },
      },
    ];

    const result = reconcileLinearMessages(messages);

    expect(result).toHaveLength(1);
    expect(result[0]?._source).toBe("jsonl");
    expect(result[0]?.uuid).toBe("codex-2-2026-06-30T02:01:12.931Z");
  });

  it("merges an attached opening turn by visible text and attachment identity", () => {
    const prompt = "Please inspect this screenshot.";
    const attachmentLine =
      "- [image.png](</project/.attachments/session-a/image.png>) (42 kb, image/png, 321x460)";
    const messages: Message[] = [
      {
        uuid: "live-opening",
        type: "user",
        timestamp: "2026-06-30T03:15:06.807Z",
        _source: "sdk",
        message: { role: "user", content: prompt },
        attachments: [
          {
            id: "file-1",
            originalName: "image.png",
            path: "/project/.attachments/session-a/image.png",
            size: 42_000,
            mimeType: "image/png",
          },
        ],
      },
      {
        uuid: "codex-2-2026-06-30T03:15:16.034Z",
        type: "user",
        timestamp: "2026-06-30T03:15:16.034Z",
        _source: "jsonl",
        message: {
          role: "user",
          content: `${prompt}\n\nUser uploaded files in .attachments:\n${attachmentLine}`,
        },
      },
    ];

    const result = reconcileLinearMessages(messages);

    expect(result).toHaveLength(1);
    expect(result[0]?._source).toBe("jsonl");
    expect(result[0]?.uuid).toBe("codex-2-2026-06-30T03:15:16.034Z");
  });

  it("merges same-source live duplicates of the visible opening turn", () => {
    const prompt = "Please inspect this screenshot.";
    const expanded = `${prompt}\n\nUser uploaded files in .attachments:\n- [image.png](</project/.attachments/session-a/image.png>) (42 kb, image/png, 321x460)`;
    const messages: Message[] = [
      {
        uuid: "ya-live-opening",
        type: "user",
        timestamp: "2026-06-30T03:15:06.807Z",
        _source: "sdk",
        message: { role: "user", content: expanded },
      },
      {
        uuid: "codex-live-opening",
        type: "user",
        timestamp: "2026-06-30T03:15:16.034Z",
        _source: "sdk",
        message: { role: "user", content: expanded },
      },
    ];

    const result = reconcileLinearMessages(messages);

    expect(result).toHaveLength(1);
    expect(result[0]?.uuid).toBe("codex-live-opening");
    expect(result[0]?._source).toBe("sdk");
  });

  it("does not use the startup window for later repeated user turns", () => {
    const messages: Message[] = [
      {
        uuid: "first-user",
        type: "user",
        timestamp: "2026-03-09T10:00:00.000Z",
        _source: "jsonl",
        message: { role: "user", content: "Start." },
      },
      {
        uuid: "second-user-sdk",
        type: "user",
        timestamp: "2026-03-09T10:00:10.000Z",
        _source: "sdk",
        message: { role: "user", content: "Again." },
      },
      {
        uuid: "second-user-jsonl",
        type: "user",
        timestamp: "2026-03-09T10:00:16.000Z",
        _source: "jsonl",
        message: { role: "user", content: "Again." },
      },
    ];

    const result = reconcileLinearMessages(messages);

    expect(result.map((message) => message.uuid)).toEqual([
      "first-user",
      "second-user-sdk",
      "second-user-jsonl",
    ]);
  });

  it("keeps later repeated attached user turns separate", () => {
    const prompt = "Please inspect this screenshot.";
    const expanded = `${prompt}\n\nUser uploaded files in .attachments:\n- [image.png](</project/.attachments/session-a/image.png>) (42 kb, image/png, 321x460)`;
    const messages: Message[] = [
      {
        uuid: "first-user",
        type: "user",
        timestamp: "2026-03-09T10:00:00.000Z",
        _source: "jsonl",
        message: { role: "user", content: "Start." },
      },
      {
        uuid: "assistant",
        type: "assistant",
        timestamp: "2026-03-09T10:00:02.000Z",
        _source: "jsonl",
        message: { role: "assistant", content: "Ready." },
      },
      {
        uuid: "later-user-sdk",
        type: "user",
        timestamp: "2026-03-09T10:00:10.000Z",
        _source: "sdk",
        message: { role: "user", content: expanded },
      },
      {
        uuid: "later-user-jsonl",
        type: "user",
        timestamp: "2026-03-09T10:00:16.000Z",
        _source: "jsonl",
        message: { role: "user", content: expanded },
      },
    ];

    const result = reconcileLinearMessages(messages);

    expect(result.map((message) => message.uuid)).toEqual([
      "first-user",
      "assistant",
      "later-user-sdk",
      "later-user-jsonl",
    ]);
  });

  it("excludes tool messages from the backstop when excludeTools is set", () => {
    const toolPair = (source: "sdk" | "jsonl", uuid: string, ms: string) => ({
      uuid,
      type: "assistant" as const,
      timestamp: `2026-03-09T10:00:0${ms}Z`,
      _source: source,
      message: {
        role: "assistant" as const,
        content: [
          {
            type: "tool_use",
            id: "call-x",
            name: "Bash",
            input: { command: "ls" },
          },
        ],
      },
    });
    const messages: Message[] = [
      toolPair("sdk", "sdk-tool", "0.000"),
      toolPair("jsonl", "jsonl-tool", "0.300"),
      {
        uuid: "sdk-text",
        type: "assistant",
        timestamp: "2026-03-09T10:00:00.000Z",
        _source: "sdk",
        message: { role: "assistant", content: "Done." },
      },
      {
        uuid: "jsonl-text",
        type: "assistant",
        timestamp: "2026-03-09T10:00:00.300Z",
        _source: "jsonl",
        message: { role: "assistant", content: "Done." },
      },
    ];

    // Default: backstop merges both the tool and text duplicates.
    expect(reconcileLinearMessages(messages)).toHaveLength(2);

    // excludeTools: tool duplicates are kept (they dedup by id upstream),
    // text duplicates still merge.
    const excluded = reconcileLinearMessages(messages, { excludeTools: true });
    const toolUses = excluded.filter((m) =>
      Array.isArray((m.message as { content?: unknown })?.content),
    );
    const texts = excluded.filter(
      (m) => typeof (m.message as { content?: unknown })?.content === "string",
    );
    expect(toolUses).toHaveLength(2);
    expect(texts).toHaveLength(1);
  });

  it("orders messages by timestamp for Codex's linear history", () => {
    const messages: Message[] = [
      {
        uuid: "late",
        type: "assistant",
        timestamp: "2026-03-09T10:00:03.000Z",
        _source: "sdk",
        message: { role: "assistant", content: "Third" },
      },
      {
        uuid: "early",
        type: "user",
        timestamp: "2026-03-09T10:00:01.000Z",
        _source: "jsonl",
        message: { role: "user", content: "First" },
      },
      {
        uuid: "middle",
        type: "assistant",
        timestamp: "2026-03-09T10:00:02.000Z",
        _source: "jsonl",
        message: { role: "assistant", content: "Second" },
      },
    ];

    const result = reconcileLinearMessages(messages);

    expect(result.map((message) => message.uuid)).toEqual([
      "early",
      "middle",
      "late",
    ]);
  });

  it("keeps repeated same-text messages when they are far apart", () => {
    const messages: Message[] = [
      {
        uuid: "sdk-1",
        type: "assistant",
        timestamp: "2026-03-09T10:00:00.000Z",
        _source: "sdk",
        message: { role: "assistant", content: "Done." },
      },
      {
        uuid: "jsonl-1",
        type: "assistant",
        timestamp: "2026-03-09T10:00:09.000Z",
        _source: "jsonl",
        message: { role: "assistant", content: "Done." },
      },
    ];

    const result = reconcileLinearMessages(messages);

    expect(result).toHaveLength(2);
  });

  it("dedupes exact same-source repeats from live stream replay", () => {
    const messages: Message[] = [
      {
        uuid: "sdk-1",
        type: "user",
        timestamp: "2026-03-09T10:00:00.000Z",
        _source: "sdk",
        message: { role: "user", content: "Test this." },
      },
      {
        uuid: "sdk-2",
        type: "user",
        timestamp: "2026-03-09T10:00:00.000Z",
        _source: "sdk",
        message: { role: "user", content: "Test this." },
      },
    ];

    const result = reconcileLinearMessages(messages);

    expect(result).toHaveLength(1);
    expect(result[0]?.uuid).toBe("sdk-2");
  });

  it("keeps same-source repeated text with distinct timestamps", () => {
    const messages: Message[] = [
      {
        uuid: "sdk-1",
        type: "user",
        timestamp: "2026-03-09T10:00:00.000Z",
        _source: "sdk",
        message: { role: "user", content: "now" },
      },
      {
        uuid: "sdk-2",
        type: "user",
        timestamp: "2026-03-09T10:00:01.000Z",
        _source: "sdk",
        message: { role: "user", content: "now" },
      },
    ];

    const result = reconcileLinearMessages(messages);

    expect(result).toHaveLength(2);
  });

  it("merges replay/jsonl duplicates within the tightened window", () => {
    const messages: Message[] = [
      {
        uuid: "sdk-replay-1",
        type: "assistant",
        timestamp: "2026-03-09T10:00:00.000Z",
        _source: "sdk",
        isReplay: true,
        message: {
          role: "assistant",
          content:
            "There's one small TypeScript widening issue in the new helper.",
        },
      },
      {
        uuid: "jsonl-1",
        type: "assistant",
        timestamp: "2026-03-09T10:00:01.000Z",
        _source: "jsonl",
        message: {
          role: "assistant",
          content:
            "There's one small TypeScript widening issue in the new helper.",
        },
      },
    ];

    const result = reconcileLinearMessages(messages);

    expect(result).toHaveLength(1);
    expect(result[0]?._source).toBe("jsonl");
    expect(result[0]?.uuid).toBe("jsonl-1");
  });

  it("does not merge content-identical messages beyond the tightened window", () => {
    const messages: Message[] = [
      {
        uuid: "sdk-replay-1",
        type: "assistant",
        timestamp: "2026-03-09T10:00:00.000Z",
        _source: "sdk",
        isReplay: true,
        message: {
          role: "assistant",
          content:
            "There's one small TypeScript widening issue in the new helper.",
        },
      },
      {
        uuid: "jsonl-1",
        type: "assistant",
        timestamp: "2026-03-09T10:00:45.000Z",
        _source: "jsonl",
        message: {
          role: "assistant",
          content:
            "There's one small TypeScript widening issue in the new helper.",
        },
      },
    ];

    const result = reconcileLinearMessages(messages);

    expect(result).toHaveLength(2);
  });
});

describe("reconcileClaudeQueueOperationEchoes", () => {
  const STEER_TEXT =
    "update task indicating the advisories you just mentioned all should be fixed, too";

  function optimisticEcho(
    overrides: Partial<Message> & { timestamp: string },
  ): Message {
    return {
      uuid: "ya-queue-uuid-1",
      type: "user",
      tempId: "temp-1",
      _source: "sdk",
      message: { role: "user", content: STEER_TEXT },
      ...overrides,
    } as Message;
  }

  function queueOperationRow(
    overrides: Partial<Message> & { timestamp: string },
  ): Message {
    return {
      id: "queue-operation-217-2026-07-03T20:30:24.635Z",
      type: "user",
      role: "user",
      content: STEER_TEXT,
      deferred: true,
      deferredSource: "queue-operation",
      _source: "jsonl",
      message: { role: "user", content: STEER_TEXT },
      ...overrides,
    } as Message;
  }

  it("merges the optimistic echo with the durable queue-operation row", () => {
    const echo = optimisticEcho({ timestamp: "2026-07-03T20:30:24.500Z" });
    const row = queueOperationRow({ timestamp: "2026-07-03T20:30:24.635Z" });

    const result = reconcileClaudeQueueOperationEchoes([echo, row]);
    expect(result).toHaveLength(1);
    expect(result[0]?._source).toBe("jsonl");
    expect(result[0]?.deferredSource).toBe("queue-operation");
  });

  it("keeps the durable row when the echo replays after a reload", () => {
    const row = queueOperationRow({ timestamp: "2026-07-03T20:30:24.635Z" });
    const echo = optimisticEcho({ timestamp: "2026-07-03T20:30:24.500Z" });

    const result = reconcileClaudeQueueOperationEchoes([row, echo]);
    expect(result).toHaveLength(1);
    expect(result[0]?._source).toBe("jsonl");
    expect(result[0]?.id).toBe("queue-operation-217-2026-07-03T20:30:24.635Z");
  });

  it("keeps same-text SDK echoes that the queue operation did not name", () => {
    const timestamp = "2026-07-03T20:30:24.635Z";
    const named = optimisticEcho({
      timestamp: "2026-07-03T20:30:24.500Z",
    });
    const unrelated = optimisticEcho({
      uuid: "other-input",
      timestamp,
    });
    const row = queueOperationRow({
      timestamp,
      inputMessageIds: ["ya-queue-uuid-1"],
    });
    const { messages } = mergeJSONLMessages([named, unrelated], [row]);
    expect(messages).toHaveLength(2);
    expect(messages.find((message) => message.id === row.id)?.tempId).toBe(
      named.tempId,
    );
    expect(reconcileClaudeQueueOperationEchoes(messages)).toBe(messages);
    const withoutEcho = [row, unrelated];
    expect(reconcileClaudeQueueOperationEchoes(withoutEcho)).toBe(withoutEcho);
  });

  it("pairs two identical steers one-to-one", () => {
    const echo1 = optimisticEcho({
      uuid: "ya-queue-uuid-1",
      timestamp: "2026-07-03T20:30:24.500Z",
    });
    const echo2 = optimisticEcho({
      uuid: "ya-queue-uuid-2",
      timestamp: "2026-07-03T20:30:30.000Z",
    });
    const row1 = queueOperationRow({
      id: "queue-operation-217-a",
      timestamp: "2026-07-03T20:30:24.635Z",
    });
    const row2 = queueOperationRow({
      id: "queue-operation-218-b",
      timestamp: "2026-07-03T20:30:30.100Z",
    });

    const result = reconcileClaudeQueueOperationEchoes([
      echo1,
      echo2,
      row1,
      row2,
    ]);
    expect(result).toHaveLength(2);
    expect(result.every((m) => m._source === "jsonl")).toBe(true);
  });

  it("does not pair outside the window or across different text", () => {
    const staleEcho = optimisticEcho({ timestamp: "2026-07-03T20:00:00.000Z" });
    const otherTextEcho = optimisticEcho({
      uuid: "ya-queue-uuid-3",
      timestamp: "2026-07-03T20:30:24.600Z",
      message: { role: "user", content: "different message" },
    });
    const row = queueOperationRow({ timestamp: "2026-07-03T20:30:24.635Z" });

    const result = reconcileClaudeQueueOperationEchoes([
      staleEcho,
      otherTextEcho,
      row,
    ]);
    expect(result).toHaveLength(3);
  });

  it("prefers the nearest echo so direct sends keep their own copy", () => {
    // An earlier direct send with identical text (dedups by uuid elsewhere).
    const directEcho = optimisticEcho({
      uuid: "direct-send-uuid",
      timestamp: "2026-07-03T20:30:00.000Z",
    });
    const steerEcho = optimisticEcho({
      uuid: "ya-queue-uuid-4",
      timestamp: "2026-07-03T20:30:24.500Z",
    });
    const row = queueOperationRow({ timestamp: "2026-07-03T20:30:24.635Z" });

    const result = reconcileClaudeQueueOperationEchoes([
      directEcho,
      steerEcho,
      row,
    ]);
    expect(result).toHaveLength(2);
    const remainingUuids = result.map((m) => m.uuid);
    expect(remainingUuids).toContain("direct-send-uuid");
    expect(remainingUuids).not.toContain("ya-queue-uuid-4");
  });

  it("is a no-op without queue-operation rows", () => {
    const echo = optimisticEcho({ timestamp: "2026-07-03T20:30:24.500Z" });
    const plain: Message = {
      uuid: "assistant-1",
      type: "assistant",
      timestamp: "2026-07-03T20:30:25.000Z",
      _source: "jsonl",
      message: { role: "assistant", content: "ok" },
    };
    const input = [echo, plain];
    expect(reconcileClaudeQueueOperationEchoes(input)).toBe(input);
  });

  // Interrupt/dequeue-path delivery: the CLI writes one real user row joining
  // the dequeued texts with "\n" and no queue-operation row is served, so the
  // echoes must pair against the durable turn itself (see the
  // reconcileDequeueDeliveredTurns comment in linearMessageDedup.ts).
  describe("dequeue-delivered turns", () => {
    const STEER_1 = "ok, i suppose a fine tune with a large set of items";
    const STEER_2 = "we would ALSO benefit from FTing on our prompt format";

    function steerEcho(
      overrides: Partial<Message> & { timestamp: string; uuid: string },
    ): Message {
      return {
        type: "user",
        tempId: `temp-${overrides.uuid}`,
        _source: "sdk",
        message: { role: "user", content: STEER_1 },
        ...overrides,
      } as Message;
    }

    function interruptMarker(timestamp: string): Message {
      return {
        uuid: "marker-1",
        type: "user",
        timestamp,
        _source: "jsonl",
        message: {
          role: "user",
          content: "[Request interrupted by user for tool use]",
        },
      };
    }

    function deliveredRow(
      overrides: Partial<Message> & { timestamp: string },
    ): Message {
      return {
        uuid: "cli-user-uuid-1",
        type: "user",
        parentUuid: "marker-1",
        _source: "jsonl",
        message: { role: "user", content: STEER_1 },
        ...overrides,
      } as Message;
    }

    it("relocates stranded echoes into the concatenated post-interrupt row", () => {
      const echo1 = steerEcho({
        uuid: "ya-uuid-1",
        timestamp: "2026-07-04T04:59:17.000Z",
      });
      const echo2 = steerEcho({
        uuid: "ya-uuid-2",
        timestamp: "2026-07-04T05:02:42.000Z",
        message: { role: "user", content: STEER_2 },
      });
      const marker = interruptMarker("2026-07-04T05:02:50.293Z");
      const row = deliveredRow({
        timestamp: "2026-07-04T05:02:50.302Z",
        message: { role: "user", content: `${STEER_1}\n${STEER_2}` },
      });

      const result = reconcileClaudeQueueOperationEchoes([
        echo1,
        echo2,
        marker,
        row,
      ]);
      expect(result).toHaveLength(2);
      expect(result[0]?.uuid).toBe("marker-1");
      expect(result[1]?.uuid).toBe("cli-user-uuid-1");
      expect(result[1]?._source).toBe("jsonl");
      expect(result[1]?.tempIds).toEqual(["temp-ya-uuid-1", "temp-ya-uuid-2"]);
    });

    it("pairs a single-echo delivery by exact text", () => {
      const echo = steerEcho({
        uuid: "ya-uuid-1",
        timestamp: "2026-07-04T05:33:46.000Z",
      });
      const marker = interruptMarker("2026-07-04T05:34:10.000Z");
      const row = deliveredRow({ timestamp: "2026-07-04T05:34:10.100Z" });

      const result = reconcileClaudeQueueOperationEchoes([echo, marker, row]);
      expect(result).toHaveLength(2);
      expect(result[1]?.uuid).toBe("cli-user-uuid-1");
      expect(result[1]?.tempId).toBe("temp-ya-uuid-1");
    });

    it("leaves echoes alone when the row text is not their concatenation", () => {
      const echo = steerEcho({
        uuid: "ya-uuid-1",
        timestamp: "2026-07-04T05:33:46.000Z",
      });
      const row = deliveredRow({
        timestamp: "2026-07-04T05:34:10.100Z",
        message: { role: "user", content: `${STEER_1} plus trailing extra` },
      });

      const result = reconcileClaudeQueueOperationEchoes([echo, row]);
      expect(result).toHaveLength(2);
      expect(result[0]?._source ?? "sdk").toBe("sdk");
    });

    it("ignores provider stream copies without a self-send marker", () => {
      const streamCopy: Message = {
        uuid: "cli-user-uuid-1",
        type: "user",
        timestamp: "2026-07-04T05:34:10.100Z",
        _source: "sdk",
        message: { role: "user", content: STEER_1 },
      };
      const row = deliveredRow({ timestamp: "2026-07-04T05:34:10.100Z" });

      const input = [streamCopy, row];
      expect(reconcileClaudeQueueOperationEchoes(input)).toBe(input);
    });

    it("does not consume an echo composed after the delivery", () => {
      const lateEcho = steerEcho({
        uuid: "ya-uuid-late",
        timestamp: "2026-07-04T06:00:00.000Z",
      });
      const row = deliveredRow({ timestamp: "2026-07-04T05:34:10.100Z" });

      const result = reconcileClaudeQueueOperationEchoes([row, lateEcho]);
      expect(result).toHaveLength(2);
    });

    it("backtracks when a shorter echo shadows the matching one", () => {
      const shortEcho = steerEcho({
        uuid: "ya-uuid-short",
        timestamp: "2026-07-04T05:33:40.000Z",
        message: { role: "user", content: "deploy" },
      });
      const longEcho = steerEcho({
        uuid: "ya-uuid-long",
        timestamp: "2026-07-04T05:33:46.000Z",
        message: { role: "user", content: "deploy\nthen verify" },
      });
      const row = deliveredRow({
        timestamp: "2026-07-04T05:34:10.100Z",
        message: { role: "user", content: "deploy\nthen verify" },
      });

      const result = reconcileClaudeQueueOperationEchoes([
        shortEcho,
        longEcho,
        row,
      ]);
      expect(result).toHaveLength(2);
      const remaining = result.map((m) => m.uuid);
      expect(remaining).toContain("ya-uuid-short");
      expect(remaining).not.toContain("ya-uuid-long");
    });
  });
});

describe("reconcileCodexSteerEchoes", () => {
  const STEER = "answer this after the long-running command";

  function steerEcho(
    overrides: Partial<Message> & { timestamp: string },
  ): Message {
    return {
      uuid: "ya-steer-uuid",
      type: "user",
      tempId: "temp-steer",
      _source: "sdk",
      messageMetadata: { deliveryIntent: "steer" },
      message: { role: "user", content: STEER },
      ...overrides,
    } as Message;
  }

  function durableRow(
    overrides: Partial<Message> & { timestamp: string },
  ): Message {
    return {
      uuid: "codex-durable-user",
      type: "user",
      _source: "jsonl",
      codexUserTurnProvenance: "paired",
      message: { role: "user", content: STEER },
      ...overrides,
    } as Message;
  }

  it("pairs an old optimistic steer with its durable user row", () => {
    const echo = steerEcho({ timestamp: "2026-07-23T03:10:00.000Z" });
    const row = durableRow({ timestamp: "2026-07-23T03:19:08.210Z" });

    const result = reconcileCodexSteerEchoes([echo, row]);

    expect(result).toHaveLength(1);
    expect(result[0]?._source).toBe("jsonl");
    expect(result[0]?.uuid).toBe("codex-durable-user");
    expect(result[0]?.tempId).toBe("temp-steer");
  });

  it("does not pair direct sends or provider stream copies", () => {
    const direct = steerEcho({
      uuid: "ya-direct-uuid",
      timestamp: "2026-07-23T03:10:00.000Z",
      messageMetadata: { deliveryIntent: "direct" },
    });
    const providerCopy = steerEcho({
      uuid: "codex-stream-user",
      tempId: undefined,
      timestamp: "2026-07-23T03:19:08.200Z",
      messageMetadata: undefined,
    });
    const row = durableRow({ timestamp: "2026-07-23T03:19:08.210Z" });

    expect(reconcileCodexSteerEchoes([direct, providerCopy, row])).toHaveLength(
      3,
    );
  });

  it("does not pair a steer composed after an older identical row", () => {
    const row = durableRow({ timestamp: "2026-07-23T03:10:00.000Z" });
    const echo = steerEcho({ timestamp: "2026-07-23T03:10:03.000Z" });

    expect(reconcileCodexSteerEchoes([row, echo])).toHaveLength(2);
  });
});

describe("reconcileSelfSendUserEchoes", () => {
  const PROMPT = "check the relay health before the handoff";

  function echo(overrides: Partial<Message> & { timestamp: string }): Message {
    return {
      uuid: "ya-queue-uuid",
      type: "user",
      tempId: "temp-send",
      _source: "sdk",
      messageMetadata: { deliveryIntent: "direct" },
      message: { role: "user", content: PROMPT },
      ...overrides,
    } as Message;
  }

  function durableRow(
    overrides: Partial<Message> & { timestamp: string },
  ): Message {
    return {
      uuid: "grok-evt-session-2",
      type: "user",
      _source: "jsonl",
      message: { role: "user", content: PROMPT },
      ...overrides,
    } as Message;
  }

  it("confirms a direct send against Grok's own durable user row", () => {
    // Grok stamps its row to whole seconds, so the row can read slightly
    // earlier than the echo it confirms.
    const sent = echo({ timestamp: "2026-09-08T21:05:56.400Z" });
    const row = durableRow({ timestamp: "2026-09-08T21:05:56.000Z" });

    const result = reconcileSelfSendUserEchoes([sent, row]);

    expect(result).toHaveLength(1);
    expect(result[0]?._source).toBe("jsonl");
    expect(result[0]?.uuid).toBe("grok-evt-session-2");
    expect(result[0]?.tempId).toBe("temp-send");
  });

  it("confirms an interject the agent drained minutes later", () => {
    const sent = echo({
      timestamp: "2026-09-08T21:05:56.000Z",
      messageMetadata: { deliveryIntent: "steer" },
    });
    const row = durableRow({ timestamp: "2026-09-08T21:12:31.000Z" });

    expect(reconcileSelfSendUserEchoes([sent, row])).toHaveLength(1);
  });

  it("confirms Pi's self-send when the durable prompt follows a long turn", () => {
    const sentAt = "2026-12-18T13:05:00.000Z";
    const previous = durableRow({
      uuid: "pi-earlier-prompt",
      timestamp: "2026-12-18T13:00:00.000Z",
      message: { role: "user", content: "Run the first check" },
    });
    const row = durableRow({
      uuid: "pi-native-prompt",
      timestamp: "2026-12-18T13:08:00.000Z",
    });

    const state = reduceSessionDetailActions([
      {
        type: "loadPersistedTranscript",
        session: {
          id: "pi-session",
          projectId: toUrlProjectId("/project"),
          provider: "pi",
          title: "Pi catch-up",
          fullTitle: "Pi catch-up",
          ownership: { owner: "none" },
          createdAt: previous.timestamp ?? sentAt,
          updatedAt: sentAt,
          messageCount: 1,
        },
        messages: [previous],
      },
      { type: "applyStreamMessage", message: echo({ timestamp: sentAt }) },
      { type: "applyCatchupMessages", messages: [row] },
    ]);

    expect(state.messages.map((message) => message.uuid)).toEqual([
      "pi-earlier-prompt",
      "pi-native-prompt",
    ]);
    expect(state.messages[1]).toMatchObject({
      tempId: "temp-send",
      _source: "jsonl",
    });
  });

  it("still confirms after a same-uuid provider re-echo keeps the self-send marker", () => {
    const sent = echo({ timestamp: "2026-09-08T21:05:56.400Z" });
    let messages = mergeStreamMessage([], sent).messages;
    messages = mergeStreamMessage(messages, {
      uuid: sent.uuid,
      type: "user",
      timestamp: "2026-09-08T21:05:56.450Z",
      message: { role: "user", content: PROMPT },
    }).messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]?.tempId).toBe("temp-send");

    const result = reconcileSelfSendUserEchoes([
      messages[0]!,
      durableRow({ timestamp: "2026-09-08T21:05:56.000Z" }),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]?.uuid).toBe("grok-evt-session-2");
    expect(result[0]?.tempId).toBe("temp-send");
  });

  it("leaves provider stream copies and later resends alone", () => {
    const providerCopy = echo({
      uuid: "grok-stream-user",
      tempId: undefined,
      timestamp: "2026-09-08T21:05:56.000Z",
      messageMetadata: undefined,
    });
    const row = durableRow({ timestamp: "2026-09-08T21:05:56.100Z" });
    const laterResend = echo({ timestamp: "2026-09-08T21:06:20.000Z" });

    expect(
      reconcileSelfSendUserEchoes([providerCopy, row, laterResend]),
    ).toHaveLength(3);
  });

  it("keeps a second identical turn apart from a row that names its input", () => {
    const row = durableRow({
      uuid: "ya-first",
      inputMessageIds: ["ya-first"],
      timestamp: "2026-12-22T14:00:00.000Z",
    });
    const second = echo({
      uuid: "ya-second",
      tempId: "temp-second",
      timestamp: "2026-12-22T14:00:01.000Z",
    });

    const messages = [row, second];
    expect(reconcileSelfSendUserEchoes(messages)).toBe(messages);
    // The same pair without a named input is an older session's one turn.
    const { inputMessageIds: _, ...unnamed } = row;
    expect(reconcileSelfSendUserEchoes([unnamed, second])).toHaveLength(1);
  });

  it("confirms two Grok interjects one-to-one against split durable rows", () => {
    const first = echo({
      uuid: "ya-queue-1",
      tempId: "temp-1",
      timestamp: "2026-09-09T07:00:00.400Z",
      message: { role: "user", content: "first steer" },
    });
    const second = echo({
      uuid: "ya-queue-2",
      tempId: "temp-2",
      timestamp: "2026-09-09T07:00:01.200Z",
      message: { role: "user", content: "second steer" },
    });
    const row1 = durableRow({
      uuid: "grok-evt-session-2",
      timestamp: "2026-09-09T07:00:04.000Z",
      message: { role: "user", content: "first steer" },
    });
    const row2 = durableRow({
      uuid: "grok-evt-session-2#1",
      timestamp: "2026-09-09T07:00:04.000Z",
      message: { role: "user", content: "second steer" },
    });

    const result = reconcileSelfSendUserEchoes([first, second, row1, row2]);
    expect(result).toHaveLength(2);
    expect(result[0]?.tempId).toBe("temp-1");
    expect(result[0]?.uuid).toBe("grok-evt-session-2");
    expect(result[0]?._source).toBe("jsonl");
    expect(result[1]?.tempId).toBe("temp-2");
    expect(result[1]?.uuid).toBe("grok-evt-session-2#1");
    expect(result[1]?._source).toBe("jsonl");
  });

  it("does not confirm either echo against a concatenated envelope remainder", () => {
    const first = echo({
      uuid: "ya-queue-1",
      tempId: "temp-1",
      timestamp: "2026-09-09T07:00:00.400Z",
      message: { role: "user", content: "first steer" },
    });
    const second = echo({
      uuid: "ya-queue-2",
      tempId: "temp-2",
      timestamp: "2026-09-09T07:00:01.200Z",
      message: { role: "user", content: "second steer" },
    });
    const joined = durableRow({
      uuid: "grok-evt-session-2",
      timestamp: "2026-09-09T07:00:04.000Z",
      message: {
        role: "user",
        content:
          "first steer\n</user_query>\nMake sure to complete any unfinished tasks from previous turns.\nThe user sent a message while you were working:\n<user_query>\nsecond steer",
      },
    });

    const result = reconcileSelfSendUserEchoes([first, second, joined]);
    expect(result).toHaveLength(3);
    expect(result.map((message) => message.tempId)).toEqual([
      "temp-1",
      "temp-2",
      undefined,
    ]);
  });
});
