import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ContentSchema,
  ConversationQuerySchema,
  SnapshotEnvelopeSchema,
  type Conversation,
} from "../src/conversation-snapshot.js";

function read(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL(`./fixtures/conversation-snapshot/${name}`, import.meta.url),
      "utf8",
    ),
  );
}
function conversation(name: string): Conversation {
  const { view } = SnapshotEnvelopeSchema.parse(read(name));
  if (view.kind !== "conversation") throw new Error("Expected a conversation");
  return view;
}
const invalid = read("invalid-snapshots.json") as Array<{
  name: string;
  payload: unknown;
}>;

describe("conversation snapshot schema", () => {
  it.each([
    ["claude-conversation.json", 4],
    ["codex-conversation.json", 4],
    ["claude-tail.json", 2],
    ["waiting-history.json", 1],
  ])("parses %s", (file, messageCount) => {
    const { messages, coverage } = conversation(file);
    expect(messages).toHaveLength(messageCount);
    expect(coverage.returnedMessages).toBe(messageCount);
    expect(new Set(messages.map((message) => message.id)).size).toBe(
      messageCount,
    );
  });

  it.each(invalid)("rejects $name", ({ payload }) => {
    expect(() => SnapshotEnvelopeSchema.parse(payload)).toThrow();
  });

  it("preserves unknown content and pending requests without making them actionable", () => {
    const view = conversation("waiting-history.json");
    expect(view.messages[0]?.content[1]).toEqual({
      kind: "unknown",
      originalKind: "future-diagram",
      raw: {
        kind: "future-diagram",
        version: 2,
        payload: { nodes: ["one"], enabled: true },
      },
    });
    expect(view.pendingRequests[1]).toMatchObject({
      kind: "unknown",
      originalKind: "future-approval",
      raw: { canApprove: true },
    });
    expect(view.pendingRequests[1]).not.toHaveProperty("canApprove");
    expect(view.pendingRequests[0]).toMatchObject({
      kind: "question",
      canAnswer: false,
    });
  });

  it("counts messages after grouping; a complete tail need not be complete history", () => {
    const full = conversation("claude-conversation.json");
    const tail = conversation("claude-tail.json");
    expect(tail.messages).toEqual(full.messages.slice(-2));
    expect(tail.coverage).toMatchObject({
      compactions: 2,
      maxMessages: 2,
      earlierInScope: true,
      completeForRequest: true,
      limitedBy: ["maxMessages"],
    });
    const activity = full.messages[1]!.content.find(
      (c) => c.kind === "activity",
    );
    expect(activity).toMatchObject({ toolCount: 4, failedToolCount: 1 });
  });

  it("ignores additive known fields but keeps unknown raw objects independent", () => {
    const known = ContentSchema.parse({
      kind: "text",
      format: "plain",
      text: "hello",
      future: true,
    });
    expect(known).not.toHaveProperty("future");
    const input = { kind: "future", payload: { value: 1 } };
    const unknown = ContentSchema.parse(input);
    input.payload.value = 2;
    expect(unknown).toMatchObject({ raw: { payload: { value: 1 } } });
    expect(
      ContentSchema.parse({ kind: "__proto__", payload: null }),
    ).toMatchObject({ kind: "unknown", originalKind: "__proto__" });
  });

  it("uses Unicode code points for known text and unknown discriminator bounds", () => {
    expect(
      ContentSchema.parse({
        kind: "text",
        format: "plain",
        text: "👋".repeat(16000),
      }).kind,
    ).toBe("text");
    expect(() =>
      ContentSchema.parse({
        kind: "text",
        format: "plain",
        text: "👋".repeat(16001),
      }),
    ).toThrow();
    expect(ContentSchema.parse({ kind: "👋".repeat(128) }).kind).toBe(
      "unknown",
    );
    expect(() => ContentSchema.parse({ kind: "👋".repeat(129) })).toThrow();
  });

  it("requires explicit bounded history queries and nullable anchors", () => {
    expect(
      ConversationQuerySchema.parse({
        sessionId: "s",
        maxMessages: 20,
        anchorMessageId: null,
      }),
    ).toMatchObject({ maxMessages: 20 });
    for (const maxMessages of [0, 101, 1.5]) {
      expect(() =>
        ConversationQuerySchema.parse({
          sessionId: "s",
          maxMessages,
          anchorMessageId: null,
        }),
      ).toThrow();
    }
  });
});
