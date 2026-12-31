// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import {
  askFingerprint,
  parseYaAskBlocks,
  proseWithoutYaAsks,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import { buildSessionDetailRenderItems } from "./sessionDetail/renderItems";
import { parseSessionNavigationState } from "./sessionNavigationState";
import {
  collectAsyncQuestions,
  findQuestionTarget,
  getQuestionElapsedMs,
  getQuestionReminderStage,
  QUESTION_REMINDER_MAX_AGE_MS,
} from "./asyncQuestions";

describe("async question reminders", () => {
  it("counts a manual answer alongside a boss note but ignores automation and peer input", () => {
    const messages = [
      {
        type: "assistant",
        uuid: "ask",
        content:
          "[YA-ASK mode=async]\nQ: Color?\n[/YA-ASK]\n[YA-ASK mode=blocking]\nQ: Size?\n[/YA-ASK]",
      },
      {
        type: "assistant",
        uuid: "done",
        content: "[YA-DONE scope=all]\nSummary: Complete.\n[/YA-DONE]",
      },
      {
        type: "user",
        uuid: "wake",
        content: "Job completed",
        messageMetadata: { origin: "automation" },
      },
      {
        type: "user",
        uuid: "peer",
        content: "Progress",
        deliveredBySession: { sessionId: "worker" },
      },
      {
        type: "user",
        uuid: "boss",
        content:
          "(5s ago)\n\n<ya-boss>\nReport\n</ya-boss>\n\nNews of the sessions under you.",
      },
    ];
    const before = collectAsyncQuestions(
      buildSessionDetailRenderItems({ messages }),
    );
    expect(before.map((q) => [q.age, q.answer])).toEqual([
      [0, undefined],
      [0, undefined],
    ]);
    const after = collectAsyncQuestions(
      buildSessionDetailRenderItems({
        messages: [
          ...messages,
          {
            type: "user",
            uuid: "reply",
            content: "<ya-boss>\nNews\n</ya-boss>\n\n> Size?\n\nLarge",
          },
        ],
      }),
    );
    expect(after.map((q) => [q.age, q.answer])).toEqual([
      [1, undefined],
      [1, "Large"],
    ]);
  });

  it("lets a boss's quote answer one question without aging the rest", () => {
    const questions = collectAsyncQuestions(
      buildSessionDetailRenderItems({
        messages: [
          {
            type: "assistant",
            uuid: "ask",
            content:
              "[YA-ASK mode=async]\nQ: Color?\n[/YA-ASK]\n[YA-ASK mode=blocking]\nQ: Size?\n[/YA-ASK]\n[YA-ASK mode=blocking]\nQ: Ship?\n[/YA-ASK]",
          },
          {
            type: "user",
            uuid: "coordination",
            content: "> Size?\n\nBoss: large",
            messageMetadata: { origin: "coordination" },
          },
          {
            type: "user",
            uuid: "delivered",
            content: "> Color?\n\nBoss: red",
            deliveredBySession: { sessionId: "boss" },
          },
        ],
      }),
    );
    expect(
      questions.map(({ title, age, answer }) => [title, age, answer]),
    ).toEqual([
      ["Color?", 0, "Boss: red"],
      ["Size?", 0, "Boss: large"],
      ["Ship?", 0, undefined],
    ]);
  });

  it("closes a passed-on question by YA's note, not by a later turn to the boss", () => {
    const collect = (...later: { uuid: string; content: string }[]) =>
      collectAsyncQuestions(
        buildSessionDetailRenderItems({
          messages: [
            {
              type: "assistant",
              uuid: "ask",
              content:
                "[YA-ASK mode=blocking session=worker-1 ask=m1:0]\n[/YA-ASK]",
            },
            ...later.map((turn) => ({ type: "user" as const, ...turn })),
          ],
        }),
      )[0];
    const chat = { uuid: "u1", content: "What else is running?" };
    expect(collect(chat)).toMatchObject({
      title: "Question from session worker-1",
      wordless: true,
      age: 1,
    });
    expect(collect(chat)).not.toHaveProperty("answer");
    const note =
      '<ya-boss>\nNews:\n  User answered worker-1 (ask=m1:0): "Merge"\n</ya-boss>';
    expect(
      collect(chat, {
        uuid: "u2",
        content: `${note}\n\nNews of the sessions under you.`,
      })?.answer,
    ).toBe("Merge");
    expect(
      collect({ uuid: "u2", content: note.replace("worker-1", "worker-2") }),
    ).not.toHaveProperty("answer");
  });

  it("reads a question from the address where there is no route state", () => {
    const search = `?tailTurns=32&ask=${encodeURIComponent("agy:step-3:text:2")}`;
    expect(parseSessionNavigationState(null, search).asyncQuestion).toEqual({
      messageId: "agy:step-3:text",
      index: 2,
    });
    const stated = { messageId: "m", index: 0, title: "Known" };
    expect(
      parseSessionNavigationState({ asyncQuestion: stated }, search)
        .asyncQuestion,
    ).toEqual(stated);
    expect(
      parseSessionNavigationState(null, "?ask=broken").asyncQuestion,
    ).toBeUndefined();
  });

  it.each(["async", "blocking"])(
    "opens a %s Antigravity log preview on the live reply",
    (mode) => {
      const title = "Which layout?";
      const content = `Ready.\n[YA-ASK mode=${mode}]\nQ: ${title}\nOptions: Phone | Desktop\n[/YA-ASK]`;
      const askedAtMs = Date.parse("2026-12-25T22:20:34Z");
      const target = parseSessionNavigationState({
        asyncQuestion: {
          messageId: "agy:step-506:text",
          index: 0,
          title,
          askedAtMs,
          askFingerprint: askFingerprint(parseYaAskBlocks(content)[0]!),
        },
      }).asyncQuestion!;
      const project = (body: string) =>
        collectAsyncQuestions(
          buildSessionDetailRenderItems({
            provider: "antigravity",
            messages: [-410000, 5162].map((offset, i) => ({
              type: "assistant",
              uuid: `agy:turn-${i}:8`,
              timestamp: new Date(askedAtMs + offset).toISOString(),
              message: { role: "assistant", content: body },
            })),
          }),
        );
      expect(project(content.slice(0, -1))).toHaveLength(0);
      const questions = project(content);
      const merged = project(
        content.replace(title, "First pass?") + "\n" + content,
      );
      expect(
        findQuestionTarget(merged, { ...target, askedAtMs: askedAtMs + 12000 }),
      ).toMatchObject({ index: 1, title });
      expect(
        findQuestionTarget(project(content.replace("Phone", "Tablet")), target),
      ).toBeUndefined();
      expect(findQuestionTarget(questions, target)).toMatchObject({
        mode,
        renderId: "agy:turn-1:8",
        options: ["Phone", "Desktop"],
      });
      expect(
        findQuestionTarget(questions, {
          ...target,
          messageId: "other:step-506:text",
        }),
      ).toBeUndefined();
      const ambiguous = [
        ...questions,
        { ...questions[1]!, messageId: "agy:another:1" },
      ];
      expect(findQuestionTarget(ambiguous, target)).toBeUndefined();
      expect(
        findQuestionTarget(ambiguous, { ...target, messageId: "agy:turn-1:8" }),
      ).toBe(questions[1]);
    },
  );

  it("removes only complete question cards from the surrounding prose", () => {
    const ask = "[YA-ASK mode=blocking]\nQ: Ready?\n[/YA-ASK]";
    const example = `~~~\n${ask}\n~~~`;
    const partial = ask.slice(0, -1);
    expect(proseWithoutYaAsks(ask)).toBe("");
    expect(
      proseWithoutYaAsks([example, ask, "Next", ask, partial].join("\r\n")),
    ).toBe([example, "Next", partial].join("\n"));
  });

  it("counts questions separately and ages them by subsequent user prompts", () => {
    const items: RenderItem[] = [
      {
        type: "text",
        sourceBlockIndex: 0,
        id: "question-text",
        text: "Choose a color",
        sourceMessages: [
          {
            type: "assistant",
            uuid: "question-message",
            timestamp: "2026-11-10T08:00:00.000Z",
            codexAgentMessageDelivery: "async",
            codexAsyncQuestions: [
              { title: "Choose a color", options: ["Blue", "Green"] },
              { title: "Anything else?", options: null },
            ],
          },
        ],
      },
      {
        type: "user_prompt",
        id: "reply",
        content: "Continue the work",
        sourceMessages: [],
      },
      {
        type: "text",
        sourceBlockIndex: 0,
        id: "ordinary",
        text: "Another update",
        sourceMessages: [],
      },
    ];
    const questions = collectAsyncQuestions(items);
    const askedAtMs = Date.parse("2026-11-10T08:00:00.000Z");
    expect(
      questions.map(({ title, age, renderId, askedAtMs }) => ({
        title,
        age,
        renderId,
        askedAtMs,
      })),
    ).toEqual([
      { title: "Choose a color", age: 1, renderId: "question-text", askedAtMs },
      { title: "Anything else?", age: 1, renderId: "question-text", askedAtMs },
    ]);
    expect(collectAsyncQuestions([items[0]!, ...items])).toHaveLength(2);
  });

  it("recovers a sent quote reply without saved browser records", () => {
    const question: RenderItem = {
      type: "text",
      sourceBlockIndex: 0,
      id: "question",
      text: "First line\nSecond line?",
      sourceMessages: [
        {
          type: "assistant",
          uuid: "source",
          codexAgentMessageDelivery: "async",
          codexAsyncQuestions: [
            { title: "First line\nSecond line?", options: null },
          ],
        },
      ],
    };
    const reply: RenderItem = {
      type: "user_prompt",
      id: "reply",
      content: "> First line\n> Second line?\n\nUse the new defaults.",
      sourceMessages: [],
    };
    expect(collectAsyncQuestions([question, reply])[0]).toMatchObject({
      answer: "Use the new defaults.",
    });
    expect(
      collectAsyncQuestions([
        question,
        {
          ...reply,
          content: [{ type: "text", text: reply.content as string }],
        },
      ])[0],
    ).toMatchObject({ answer: "Use the new defaults." });
    expect(collectAsyncQuestions([reply, question])[0]).not.toHaveProperty(
      "answer",
    );
    for (const content of [
      "Continue",
      "> First line\n\nYes",
      "> First line\n> Second line?",
    ])
      expect(
        collectAsyncQuestions([question, { ...reply, content }])[0],
      ).not.toHaveProperty("answer");
    const repeated = {
      ...question,
      id: "repeated",
      sourceMessages: [
        {
          ...question.sourceMessages[0]!,
          uuid: "repeated-source",
        },
      ],
    };
    expect(
      collectAsyncQuestions([question, repeated, reply]).map((q) => q.answer),
    ).toEqual([undefined, "Use the new defaults."]);
    const later = Array.from(
      { length: 32 },
      (_, index): RenderItem => ({
        type: "user_prompt",
        id: `later-${index}`,
        content: "Continue",
        sourceMessages: [],
      }),
    );
    expect(
      collectAsyncQuestions([question, reply, ...later])[0],
    ).not.toHaveProperty("answer");
  });

  it("ages visibility in two stages without treating typing as an answer", () => {
    expect(getQuestionReminderStage(0, 0)).toBe("recent");
    expect(getQuestionReminderStage(3, 0)).toBe("quiet");
    expect(getQuestionReminderStage(0, 160)).toBe("quiet");
    expect(getQuestionReminderStage(8, 0)).toBe("retired");
    expect(getQuestionReminderStage(0, 600)).toBe("retired");
  });

  it("retires a question by its age when no turns follow it", () => {
    const now = Date.parse("2026-11-13T08:00:00.000Z");
    const day = 24 * 60 * 60 * 1000;
    const stale = now - QUESTION_REMINDER_MAX_AGE_MS;
    expect(
      getQuestionReminderStage(0, 0, 3, getQuestionElapsedMs({}, now)),
    ).toBe("recent");
    expect(
      getQuestionReminderStage(
        0,
        0,
        3,
        getQuestionElapsedMs({ askedAtMs: now - day }, now),
      ),
    ).toBe("recent");
    expect(
      getQuestionReminderStage(
        0,
        0,
        3,
        getQuestionElapsedMs({ askedAtMs: stale }, now),
      ),
    ).toBe("retired");
    // Without its own time, a preview is at least as old as the session's
    // last activity; its own time wins when present.
    expect(getQuestionElapsedMs({ sessionActivityMs: stale }, now)).toBe(
      QUESTION_REMINDER_MAX_AGE_MS,
    );
    expect(
      getQuestionElapsedMs(
        { askedAtMs: now - day, sessionActivityMs: now },
        now,
      ),
    ).toBe(day);
  });

  it("extracts [YA-ASK] blocks from non-Codex text and resolves blocking on any next turn", () => {
    const text =
      "Done.\n\n[YA-ASK mode=async]\nQ: Include metrics.json?\nOptions: Yes | No\n[/YA-ASK]\n\n[YA-ASK mode=blocking]\nQ: Drop legacy_mode?\nOptions: Clean break | Dual-write\n[/YA-ASK]";
    const items: RenderItem[] = [
      {
        type: "text",
        sourceBlockIndex: 0,
        id: "claude-turn-1",
        text,
        sourceMessages: [
          {
            type: "assistant",
            uuid: "claude-msg-1",
            timestamp: "2026-12-25T18:00:00.000Z",
            message: { role: "assistant", content: [{ type: "text", text }] },
          },
        ],
      },
    ];
    expect(
      collectAsyncQuestions(items).map(({ title, mode, options, answer }) => ({
        title,
        mode,
        options,
        answer,
      })),
    ).toEqual([
      {
        title: "Include metrics.json?",
        mode: "async",
        options: ["Yes", "No"],
        answer: undefined,
      },
      {
        title: "Drop legacy_mode?",
        mode: "blocking",
        options: ["Clean break", "Dual-write"],
        answer: undefined,
      },
    ]);

    const afterReply = collectAsyncQuestions([
      ...items,
      {
        type: "user_prompt",
        id: "user-2",
        content: "Use dual-write.",
        sourceMessages: [],
      },
    ]);
    expect(
      afterReply.map(({ title, mode, answer }) => ({ title, mode, answer })),
    ).toEqual([
      { title: "Include metrics.json?", mode: "async", answer: undefined },
      {
        title: "Drop legacy_mode?",
        mode: "blocking",
        answer: "Use dual-write.",
      },
    ]);
  });
});
