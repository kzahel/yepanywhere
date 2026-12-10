import { describe, expect, it } from "vitest";
import { projectTranscriptMessages } from "./messageProjection.js";
import {
  hasClaudeNarrationSignature,
  isClaudeNarrationBlock,
} from "./narration.js";
import type { Message } from "./message.js";

// Real protobuf prefixes observed in Claude Code 2.1.341 transcripts:
// field 8 (0x42) carries length-prefixed "thinking" vs "narration".
const THINKING_SIGNATURE =
  "CAQStggKEAgUGAI4AUIIdGhpbmtpbmcSDKQ8Q92GcBkuo5pSOhoMVwgwVB4O";
const NARRATION_SIGNATURE =
  "CAQS/QcKEQgUGAI4AUIJbmFycmF0aW9uEgxnucQnHV7+xC5estcaDGctSwI3";

describe("Claude narration progress summary detection", () => {
  it("distinguishes narration vs thinking signature tags", () => {
    expect(hasClaudeNarrationSignature(NARRATION_SIGNATURE)).toBe(true);
    expect(hasClaudeNarrationSignature(THINKING_SIGNATURE)).toBe(false);
    expect(hasClaudeNarrationSignature("")).toBe(false);
    expect(hasClaudeNarrationSignature(undefined)).toBe(false);
  });

  it("detects narration blocks via staysIfReplyIsCut, narration_block_indexes, or signature", () => {
    const plainThinking = {
      type: "thinking",
      thinking: "Working through options...",
      signature: THINKING_SIGNATURE,
    };
    const plainText = {
      type: "text",
      text: "Let me check the logs.",
    };

    expect(isClaudeNarrationBlock({}, plainThinking, 0)).toBe(false);
    expect(
      isClaudeNarrationBlock({ staysIfReplyIsCut: true }, plainText, 0),
    ).toBe(false);
    expect(
      isClaudeNarrationBlock({ staysIfReplyIsCut: true }, plainThinking, 0),
    ).toBe(true);
    expect(
      isClaudeNarrationBlock(
        { narration_block_indexes: [1] },
        plainThinking,
        1,
      ),
    ).toBe(true);
    expect(
      isClaudeNarrationBlock(
        { narration_block_indexes: [1] },
        plainThinking,
        0,
      ),
    ).toBe(false);
    expect(
      isClaudeNarrationBlock(
        {},
        {
          type: "thinking",
          thinking: "Tracing the Codex rescans.",
          signature: NARRATION_SIGNATURE,
        },
        0,
      ),
    ).toBe(true);
  });

  it("projects narration thinking blocks as progress-summary TextItems while keeping regular thinking and ordinary text distinct", () => {
    const messages: Message[] = [
      {
        type: "assistant",
        uuid: "msg-regular-thinking",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "Internal reasoning before narration.",
              signature: THINKING_SIGNATURE,
            },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "msg-narration",
        staysIfReplyIsCut: true,
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "Tracing `/api/sessions` rescans next.",
              signature: NARRATION_SIGNATURE,
              _html: "<p>Tracing <code>/api/sessions</code> rescans next.</p>",
            },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "msg-ordinary-text",
        message: {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "I will check the watcher next.",
            },
          ],
        },
      },
    ];

    const items = projectTranscriptMessages(messages);
    expect(items).toHaveLength(3);

    expect(items[0]).toMatchObject({
      type: "thinking",
      thinking: "Internal reasoning before narration.",
    });

    expect(items[1]).toMatchObject({
      type: "text",
      text: "Tracing `/api/sessions` rescans next.",
      isProgressSummary: true,
      augmentHtml: "<p>Tracing <code>/api/sessions</code> rescans next.</p>",
    });

    expect(items[2]).toMatchObject({
      type: "text",
      text: "I will check the watcher next.",
    });
    expect(
      items[2]?.type === "text" ? items[2].isProgressSummary : "wrong",
    ).toBeUndefined();
  });
});
