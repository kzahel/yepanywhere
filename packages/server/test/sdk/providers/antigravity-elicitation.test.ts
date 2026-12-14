import { AskUserQuestionResultSchema } from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import {
  buildAntigravityElicitationReply,
  CANCELLED_ELICITATION,
  DECLINED_ELICITATION,
  isElicitationRequest,
  parseAntigravityElicitationForm,
} from "../../../src/sdk/providers/antigravity-elicitation.js";
import {
  AntigravityPermissionRequests,
  CANCELLED_PERMISSION,
} from "../../../src/sdk/providers/antigravity-permission-requests.js";
import {
  normalizeAntigravityAskQuestionInput,
  parseAntigravityAskQuestionAnswers,
} from "../../../src/sessions/antigravity-ask-question.js";

describe("Antigravity elicitation & ask_question mapping", () => {
  it("disambiguates numeric option labels before const fallback and preserves commas in multi-select", () => {
    const params = {
      sessionId: "sess-1",
      toolCallId: "call-1",
      mode: "form",
      message: "The agent has 2 questions.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Pick a number?",
            oneOf: [
              { const: "1", title: "2" },
              { const: "2", title: "1" },
            ],
          },
          q1_other: { type: "string", title: "Other" },
          q2: {
            type: "array",
            title: "Pick phases?",
            items: {
              anyOf: [
                { const: "1", title: "Alpha, Beta" },
                { const: "2", title: "Gamma" },
              ],
            },
          },
          q2_other: { type: "string", title: "Other" },
        },
      },
    };
    const form = parseAntigravityElicitationForm(params);
    expect(form).not.toBeNull();

    const { reply, outcome } = buildAntigravityElicitationReply(form!, {
      behavior: "allow",
      updatedInput: {
        answers: {
          q1: "2",
          q2: ["Alpha, Beta", "Delta, Epsilon"],
        },
      },
    });
    expect(reply).toEqual({
      action: "accept",
      content: {
        q1: "1",
        q2: ["1"],
        q2_other: "Delta, Epsilon",
      },
    });
    expect(outcome.formattedText).toBe(
      "A1: 2\nA2: Alpha, Beta, Delta, Epsilon",
    );

    const parsed = parseAntigravityAskQuestionAnswers(
      form!.questions.map((entry) => entry.question),
      outcome.formattedText,
    );
    expect(parsed).toEqual({
      "Pick a number?": "2",
      "Pick phases?": ["Alpha, Beta", "Delta, Epsilon"],
    });
    expect(
      AskUserQuestionResultSchema.safeParse({
        questions: form!.questions.map((entry) => entry.question),
        answers: parsed,
      }).success,
    ).toBe(true);
  });

  it("rejects non-form or unsupported elicitation schemas cleanly", () => {
    expect(
      isElicitationRequest({
        sessionId: "s",
        mode: "url",
        url: "https://example.com",
      }),
    ).toBe(false);
    expect(
      isElicitationRequest({
        sessionId: "s",
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean" } },
        },
      }),
    ).toBe(false);
    expect(
      isElicitationRequest({
        sessionId: "s",
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: { count: { type: "number" } },
        },
      }),
    ).toBe(false);
  });

  it("omits User Skipped from parsed answers unless it is an actual option", () => {
    const normalized = normalizeAntigravityAskQuestionInput({
      questions: [
        { question: "Q1?", options: ["A", "B"], is_multi_select: false },
        {
          question: "Q2?",
          options: ["User Skipped", "Other"],
          is_multi_select: false,
        },
      ],
    });
    expect(normalized).toBeDefined();
    expect(
      parseAntigravityAskQuestionAnswers(
        normalized!.questions,
        "A1: User Skipped\nA2: User Skipped",
      ),
    ).toEqual({
      "Q2?": "User Skipped",
    });
  });

  it("maps deny to decline and shares ID/Stop/terminal lifecycle with permissions", async () => {
    const replies: Array<{ id: unknown; reply: unknown }> = [];
    let aborted = false;
    const requests = new AntigravityPermissionRequests(
      (id, reply) => replies.push({ id, reply }),
      () => async () => ({ outcome: { outcome: "cancelled" } }),
      32,
      () => (_params, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve(DECLINED_ELICITATION);
          });
        }),
    );

    requests.observeToolCall("s1", "call-1", "in_progress");
    requests.receiveElicitation("req-1", {
      sessionId: "s1",
      toolCallId: "call-1",
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { q1: { type: "string", title: "Question?" } },
      },
    });
    // Duplicate ID across permission and elicitation withdraws first with -32600.
    requests.receive("req-1", {
      sessionId: "s1",
      toolCall: { toolCallId: "call-2" },
    });
    expect(aborted).toBe(true);
    expect(replies).toEqual([
      {
        id: "req-1",
        reply: { error: { code: -32600, message: "Duplicate request ID" } },
      },
    ]);

    // Stop cancels in-flight elicitation with CANCELLED_ELICITATION (not CANCELLED_PERMISSION).
    replies.length = 0;
    requests.observeToolCall("s1", "call-3", "in_progress");
    requests.receiveElicitation("req-2", {
      sessionId: "s1",
      toolCallId: "call-3",
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { q1: { type: "string", title: "Question?" } },
      },
    });
    requests.stop();
    expect(replies).toEqual([
      { id: "req-2", reply: { result: CANCELLED_ELICITATION } },
    ]);
    expect(CANCELLED_ELICITATION).not.toEqual(CANCELLED_PERMISSION);
  });
});
