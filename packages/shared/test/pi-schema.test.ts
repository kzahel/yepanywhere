import { describe, expect, it } from "vitest";
import {
  PiAgentEventSchema,
  PiExtensionUiRequestSchema,
  PiRpcResponseSchema,
  PiSessionEntrySchema,
  normalizePiTimestamp,
} from "../src/pi-schema/index.js";

const persistedAt = "2026-12-18T13:00:02.000Z";
const startedAt = Date.parse("2026-12-18T13:00:00.000Z");
const node = { id: "0123abcd", parentId: "4567efab", timestamp: persistedAt };
const usage = {
  input: 9,
  output: 5,
  cacheRead: 12,
  cacheWrite: 0,
  totalTokens: 26,
  cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
};

describe("PiSessionEntrySchema", () => {
  it("preserves fields added to a persisted v3 assistant message", () => {
    const entry = {
      ...node,
      type: "message",
      futureEntryField: true,
      message: {
        role: "assistant",
        yaMessageId: "ya-response-id",
        timestamp: startedAt,
        api: "openai-responses",
        provider: "example",
        model: "example-model",
        thinkingLevel: "high",
        stopReason: "toolUse",
        usage: { ...usage, futureUsageField: 1 },
        futureMessageField: { value: "kept" },
        content: [
          { type: "thinking", thinking: "Inspect the example first." },
          { type: "text", text: "Checking the example.", futureBlockField: 3 },
          {
            type: "toolCall",
            id: "call_1",
            name: "read",
            arguments: { path: "example.txt" },
          },
        ],
      },
    };
    expect(PiSessionEntrySchema.parse(entry)).toEqual(entry);
    expect(
      PiSessionEntrySchema.safeParse({ ...entry, timestamp: startedAt })
        .success,
    ).toBe(false);
  });

  const system = {
    role: "system",
    content: "",
    sections: { preamble: "Example instructions", removed: null },
    toolsAdded: [{ name: "read", description: "Read a file", parameters: {} }],
    toolsRemoved: [{ name: "write" }],
    timestamp: startedAt,
  };
  const custom = { customType: "fixture", content: "Context", display: false };
  const text = [{ type: "text", text: "Example" }];

  it.each([
    ["system", system],
    ["user", { role: "user", content: text, timestamp: persistedAt }],
    [
      "toolResult",
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "read",
        content: text,
        isError: false,
        details: { extra: true },
      },
    ],
    [
      "bashExecution",
      {
        role: "bashExecution",
        command: "pwd",
        output: "/example",
        exitCode: 0,
        cancelled: false,
        truncated: false,
      },
    ],
    ["custom", { role: "custom", ...custom }],
    [
      "branchSummary",
      { role: "branchSummary", summary: "Tried an example", fromId: null },
    ],
    [
      "compactionSummary",
      {
        role: "compactionSummary",
        summary: "Reviewed context",
        tokensBefore: 500,
      },
    ],
  ])("validates the %s message role", (_role, message) => {
    const entry = { ...node, type: "message", message };
    expect(PiSessionEntrySchema.parse(entry)).toEqual(entry);
  });

  it.each([
    {
      type: "session",
      version: 3,
      cwd: "/example",
      parentSession: "/other.jsonl",
    },
    { type: "model_change", provider: "example", modelId: "example-model" },
    { type: "thinking_level_change", thinkingLevel: "high" },
    {
      type: "compaction",
      summary: "Reviewed context",
      firstKeptEntryId: node.id,
      tokensBefore: 500,
      systemMessage: system,
    },
    { type: "branch_summary", fromId: node.id, summary: "Tried an example" },
    { type: "custom", customType: custom.customType, data: { count: 42 } },
    { type: "custom_message", ...custom },
    { type: "label", targetId: node.id },
    { type: "session_info", name: "Example" },
    {
      type: "usage",
      kind: "cache_warm",
      provider: "example",
      model: "example-model",
      usage,
    },
    { type: "context_edit", targetId: node.id, replacement: { content: text } },
    { type: "context_edit", targetId: node.id, replacement: null },
  ])("validates a $type entry", (fields) => {
    const base =
      fields.type === "session"
        ? { id: node.id, timestamp: persistedAt }
        : node;
    const entry = { ...base, ...fields };
    expect(PiSessionEntrySchema.parse(entry)).toEqual(entry);
  });
});

describe("normalizePiTimestamp", () => {
  it("prefers the entry's valid ISO timestamp over the message start", () => {
    expect(normalizePiTimestamp(persistedAt, startedAt)).toBe(persistedAt);
  });

  it("falls back to numeric or ISO message timestamps", () => {
    expect(normalizePiTimestamp("2026-02-30T00:00:00Z", startedAt)).toBe(
      "2026-12-18T13:00:00.000Z",
    );
    expect(normalizePiTimestamp(undefined, 0)).toBe("1970-01-01T00:00:00.000Z");
    expect(
      normalizePiTimestamp("December 18, 2026", "2026-12-18T14:00:00+01:00"),
    ).toBe("2026-12-18T14:00:00+01:00");
  });

  it.each([undefined, "", "2026-12-18", Number.NaN, Infinity, 9e15])(
    "returns undefined when the fallback %s is invalid",
    (timestamp) => {
      expect(normalizePiTimestamp("invalid", timestamp)).toBeUndefined();
    },
  );
});

describe("Pi RPC output schemas", () => {
  const assistant = {
    role: "assistant",
    yaMessageId: "ya-response-id",
    content: [{ type: "text", text: "Reply" }],
  };
  const toolCall = {
    type: "toolCall",
    id: "call_1",
    name: "read",
    arguments: {},
  };

  it.each([
    { type: "start" },
    { type: "text_start", contentIndex: 0 },
    { type: "text_delta", contentIndex: 0, delta: "Reply" },
    { type: "text_end", contentIndex: 0, content: "Reply" },
    { type: "thinking_start", contentIndex: 1 },
    { type: "thinking_delta", contentIndex: 1, delta: "Think" },
    { type: "thinking_end", contentIndex: 1, content: "Think" },
    { type: "toolcall_start", contentIndex: 2, id: "call_1", toolName: "read" },
    { type: "toolcall_delta", contentIndex: 2, delta: "{}" },
    { type: "toolcall_end", contentIndex: 2, toolCall },
    { type: "done", reason: "stop", message: assistant },
    { type: "error", reason: "error", error: { ...assistant, content: [] } },
  ])("validates delta-only $type updates", (assistantMessageEvent) => {
    const event = { type: "message_update", usage, assistantMessageEvent };
    expect(PiAgentEventSchema.parse(event)).toEqual(event);
  });

  it("checks required event payloads and preserves native IDs", () => {
    const messageEnd = { type: "message_end", message: assistant, extra: true };
    expect(PiAgentEventSchema.parse(messageEnd)).toEqual(messageEnd);
    expect(
      PiAgentEventSchema.safeParse({
        ...messageEnd,
        message: { ...assistant, yaMessageId: 123 },
      }).success,
    ).toBe(false);
    expect(
      PiAgentEventSchema.safeParse({
        type: "message_update",
        usage,
        assistantMessageEvent: { type: "text_delta", contentIndex: 0 },
      }).success,
    ).toBe(false);
    expect(
      PiAgentEventSchema.safeParse({
        type: "compaction_end",
        reason: "overflow",
        aborted: true,
        willRetry: false,
      }).success,
    ).toBe(true);
  });

  it("validates RPC response and extension UI method-specific fields", () => {
    const response = {
      type: "response",
      id: "req-1",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    };
    expect(PiRpcResponseSchema.parse(response)).toEqual(response);
    expect(
      PiRpcResponseSchema.safeParse({ ...response, success: false }).success,
    ).toBe(false);
    const request = {
      type: "extension_ui_request",
      id: "req-2",
      method: "select",
      title: "Choose",
      options: ["First", "Second"],
    };
    expect(PiExtensionUiRequestSchema.parse(request)).toEqual(request);
    expect(
      PiExtensionUiRequestSchema.safeParse({ ...request, method: "confirm" })
        .success,
    ).toBe(false);
  });
});
