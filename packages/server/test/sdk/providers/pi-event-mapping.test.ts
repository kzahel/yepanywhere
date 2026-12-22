import { describe, expect, it } from "vitest";
import {
  createPiStreamState,
  mapPiEvent,
} from "../../../src/sdk/providers/pi-event-mapping.js";

function mapper() {
  const stream = createPiStreamState("agent_settled");
  return (event: Parameters<typeof mapPiEvent>[0]) =>
    mapPiEvent(event, "session", stream, () => 0);
}

describe("Pi live message identity", () => {
  const delta = {
    type: "message_update",
    assistantMessageEvent: {
      type: "text_delta",
      contentIndex: 0,
      delta: "partial",
    },
  };
  const assistant = {
    role: "assistant",
    content: [{ type: "text", text: "complete" }],
  };

  it.each(["ya-assistant-id", undefined])(
    "keeps one streaming and commit ID with start stamp %s",
    (yaMessageId) => {
      const map = mapper();
      const message = { ...assistant, yaMessageId };
      expect(map({ type: "message_start", message })).toEqual([]);
      const [snapshot] = map(delta);
      expect(snapshot?.uuid).toEqual(
        yaMessageId ?? expect.stringMatching(/^pi-/),
      );
      expect(snapshot?._isStreaming).toBe(true);
      expect(map({ type: "message_end", message })).toMatchObject([
        {
          uuid: snapshot?.uuid,
          timestamp: "1970-01-01T00:00:00.000Z",
          message: assistant,
        },
      ]);
      expect(
        map({ type: "message_end", message: assistant })[0]?.uuid,
      ).not.toBe(snapshot?.uuid);
    },
  );

  it("shows an output-limit stop even for an empty commit", () => {
    const map = mapper();
    expect(
      map({
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "length",
          yaMessageId: "empty-length",
        },
      }),
    ).toMatchObject([
      {
        uuid: "empty-length",
        message: {
          content: [
            {
              type: "text",
              text: "Response truncated at the output token limit.",
            },
          ],
        },
      },
    ]);
    expect(map({ type: "agent_settled" })).toEqual([
      { type: "result", session_id: "session" },
    ]);
  });

  it("uses the final stamp when there was no start event", () => {
    const map = mapper();
    expect(
      map({
        type: "message_end",
        message: { ...assistant, yaMessageId: "final-id" },
      })[0]?.uuid,
    ).toBe("final-id");
  });
});

describe("Pi live compaction", () => {
  const start = { type: "compaction_start", reason: "manual" };
  const timestamp = "2026-12-18T13:00:02.000Z";
  const saved = {
    type: "entry_appended",
    entry: {
      type: "custom",
      customType: "yep-anywhere.compaction",
      data: { id: "compact-node", timestamp },
    },
  };
  const end = {
    type: "compaction_end",
    reason: "manual",
    aborted: false,
    willRetry: false,
    result: {
      firstKeptEntryId: "kept",
      summary: "Retained context",
      tokensBefore: 500,
    },
  };

  it("publishes a boundary at the saved node and clears the transient status", () => {
    const map = mapper();
    expect(map(start)).toMatchObject([
      { subtype: "status", status: "compacting" },
    ]);
    expect(map(saved)).toEqual([]);
    expect(map(end)).toMatchObject([
      { subtype: "status", status: null },
      {
        subtype: "compact_boundary",
        uuid: "compact-node",
        timestamp,
        compactMetadata: { preTokens: 500, trigger: "manual" },
        compactSummaryText: "Retained context",
      },
    ]);
    expect(map(end)).toMatchObject([{ subtype: "status", status: null }]);
  });

  it("clears status after an abort and leaves unextended completions to durable history", () => {
    const map = mapper();
    map(start);
    map(saved);
    expect(map({ ...end, result: undefined, aborted: true })).toMatchObject([
      { subtype: "status", status: null },
    ]);
    map(start);
    expect(map(end)).toMatchObject([{ subtype: "status", status: null }]);
  });
});
