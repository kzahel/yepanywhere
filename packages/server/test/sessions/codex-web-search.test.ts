import { compileTranscriptProjection } from "@yep-anywhere/shared/transcript/compiler";
import { describe, expect, it } from "vitest";
import {
  convertItemToSDKMessages,
  normalizeThreadItem,
} from "../../src/sdk/providers/codex-item-conversion.js";
import type { SDKMessage } from "../../src/sdk/types.js";
import { normalizeConversationEntries } from "../../src/sessions/normalization.js";
import { projectionMessages } from "./provider-session-fixtures.js";

const id = "ws_example";
const timestamp = "2026-11-30T10:00:00Z";

function liveProjectionMessages(messages: SDKMessage[]) {
  return projectionMessages(
    messages.map(({ message, ...row }) => ({
      ...row,
      message: message && {
        ...message,
        content: Array.isArray(message.content)
          ? message.content.map((block) => ({ ...block }))
          : message.content,
      },
    })),
  );
}

describe("Codex hosted web actions", () => {
  it.each([
    [
      { type: "search", query: "first", queries: ["first", "second"] },
      "search",
    ],
    [{ type: "open_page", url: "https://example.com" }, "openPage"],
    [
      { type: "find_in_page", url: "https://example.com", pattern: "target" },
      "findInPage",
    ],
    [undefined, "other"],
  ])(
    "projects live and reloaded actions identically (%j)",
    (action, liveType) => {
      const durable = normalizeConversationEntries(
        {
          provider: "codex",
          entries: [
            {
              timestamp,
              type: "response_item",
              payload: {
                type: "web_search_call",
                id,
                status: "completed",
                action,
              },
            },
            {
              timestamp,
              type: "event_msg",
              payload: {
                type: "task_complete",
                turn_id: "turn",
                last_agent_message: null,
              },
            },
          ],
        },
        "session",
      );
      const started = normalizeThreadItem({ type: "webSearch", id });
      const completed = normalizeThreadItem({
        type: "webSearch",
        id,
        action: { ...action, type: liveType },
      });
      if (!started || !completed) throw new Error("Expected normalized items");
      const liveStart = convertItemToSDKMessages(
        started,
        "session",
        "turn",
        "item/started",
      );
      const liveEnd = convertItemToSDKMessages(
        completed,
        "session",
        "turn",
        "item/completed",
      );
      const project = (
        messages: Parameters<typeof compileTranscriptProjection>[0],
      ) =>
        compileTranscriptProjection(messages)
          .filter((item) => item.type === "tool_call")
          .map(({ id, status, toolInput, toolResult }) => ({
            id,
            status,
            toolInput,
            toolResult,
          }));

      expect(project(liveProjectionMessages(liveStart))).toMatchObject([
        { id, status: "pending" },
      ]);
      const expected = [
        {
          id,
          status: "complete",
          toolInput: {
            action: action ?? { type: "other" },
            query:
              action && "query" in action ? action.query : (action?.url ?? ""),
          },
          toolResult: undefined,
        },
      ];
      expect(project(projectionMessages(durable))).toEqual(expected);
      expect(
        project(liveProjectionMessages([...liveStart, ...liveEnd])),
      ).toEqual(expected);
      expect(
        project(liveProjectionMessages([...liveEnd, ...liveStart])),
      ).toEqual(expected);
      expect(durable[0]?.orphanedToolUseIds).toEqual([id]);
    },
  );

  it("does not mark an unfinished web action as complete", () => {
    const messages = normalizeConversationEntries(
      {
        provider: "codex",
        entries: [
          {
            timestamp,
            type: "response_item",
            payload: { type: "web_search_call", id, status: "in_progress" },
          },
          {
            timestamp,
            type: "event_msg",
            payload: {
              type: "task_complete",
              turn_id: "turn",
              last_agent_message: null,
            },
          },
        ],
      },
      "session",
    );
    expect(
      compileTranscriptProjection(projectionMessages(messages)),
    ).toContainEqual(
      expect.objectContaining({ type: "tool_call", id, status: "incomplete" }),
    );
  });
});
