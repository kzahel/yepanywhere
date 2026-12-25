import { describe, expect, it } from "vitest";
import { convertClaudeSdkMessage } from "../../src/sdk/providers/claude-message-stream.js";
import { convertClaudeMessage } from "../../src/sessions/claude-message-conversion.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";

const native = {
  type: "user",
  uuid: "00000000-0000-4000-8000-000000000001",
  parentUuid: null,
  sessionId: "session",
  timestamp: "2026-12-23T10:00:00Z",
  _bodyTrimmed: true,
  message: {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "grep",
        content: "a.ts:1:parse",
        providerField: "kept",
        _trimmedOutput: { matchCount: 987, appUrls: ["http://localhost:1/"] },
      },
    ],
  },
};

/** The reader's converter is a private method. */
type Converter = { convertMessage(message: unknown, index?: number): unknown };

/** Every path that passes a Claude record's unknown fields through. */
const PATHS: Record<string, () => unknown> = {
  live: () => convertClaudeSdkMessage(native as never),
  persisted: () => convertClaudeMessage(native as never, 0, new Set()),
  "agent session": () =>
    (
      new ClaudeSessionReader({
        sessionDir: "/unused",
      }) as unknown as Converter
    ).convertMessage(native, 0),
};

describe("Claude records that carry YA's trim fields", () => {
  it.each(Object.entries(PATHS))(
    "lose them on the %s path and keep the rest",
    (_path, convert) => {
      const message = convert();
      expect(message).not.toHaveProperty("_bodyTrimmed");
      expect(message).toMatchObject({
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "grep",
              content: "a.ts:1:parse",
              providerField: "kept",
            },
          ],
        },
      });
      expect(JSON.stringify(message)).not.toContain("_trimmedOutput");
    },
  );
});
