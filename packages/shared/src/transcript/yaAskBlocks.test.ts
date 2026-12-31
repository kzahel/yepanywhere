import { describe, expect, it } from "vitest";
import {
  attentionInputType,
  parseYaAskBlocks,
  yaAskBlocksInContent,
} from "./yaAskBlocks.js";

const block = (mode: string, body: string) =>
  `[YA-ASK mode=${mode}]\n${body}\n[/YA-ASK]`;

describe("parseYaAskBlocks", () => {
  it("reads each block's mode, question and options, in order", () => {
    const text = [
      "Two things.",
      "",
      block(
        "blocking",
        "Q: Drop the old column?\nOptions: Drop it | Keep it |",
      ),
      "",
      block("async", "Q: Which name\nreads better?"),
      "Going on with the tests.",
    ].join("\r\n");
    expect(parseYaAskBlocks(text)).toEqual([
      {
        mode: "blocking",
        title: "Drop the old column?",
        options: ["Drop it", "Keep it"],
      },
      { mode: "async", title: "Which name\nreads better?", options: [] },
    ]);
  });

  it("leaves blocks that are only shown or quoted alone", () => {
    const shown = block("blocking", "Q: Shown?");
    for (const text of [
      `\`\`\`text\n${shown}\n\`\`\``,
      // A shorter fence does not close a longer one.
      `~~~~\n~~~\n${shown}\n~~~~`,
      "Write `[YA-ASK mode=blocking]` then `[/YA-ASK]` around it.",
      shown.replace(/^/gm, "> "),
      shown.replace(/^/gm, "    "),
    ])
      expect(parseYaAskBlocks(text), text).toEqual([]);
    expect(
      parseYaAskBlocks(
        `\`\`\`\n${shown}\n\`\`\`\n${block("async", "Q: Real?")}`,
      ),
    ).toMatchObject([{ title: "Real?" }]);
  });

  it("reads whose question a block passes on, with or without its words", () => {
    const passed = (attributes: string, body = "") =>
      parseYaAskBlocks(`[YA-ASK ${attributes}]\n${body}\n[/YA-ASK]`);
    const target = { sessionId: "w1", ask: { messageId: "m:2", index: 1 } };
    expect(passed("mode=async session=w1 ask=m:2:1")).toEqual([
      { mode: "async", title: "", options: [], target },
    ]);
    // In any order, with an attribute a later version may add.
    expect(
      passed("ask=m:2:1 later=x session=w1 mode=blocking", "Q: Shorter?"),
    ).toEqual([{ mode: "blocking", title: "Shorter?", options: [], target }]);
    expect(passed("mode=async session=w1 request=r9")).toMatchObject([
      { target: { sessionId: "w1", requestId: "r9" } },
    ]);
    for (const attributes of [
      "session=w1 ask=m:1",
      "mode=async session=w1",
      "mode=async session=w1 ask=m",
      "mode=async ask=m:1",
    ])
      expect(passed(attributes), attributes).toEqual([]);
  });

  it("drops a block that is malformed or not finished", () => {
    for (const text of [
      block("later", "Q: Mode?"),
      block("blocking", "Drop it?"),
      block("blocking", "Q:\nOptions: a | b"),
      "[YA-ASK]\nQ: No mode?\n[/YA-ASK]",
      "[YA-ASK mode=blocking]\nQ: Still streaming?",
      "[YA-ASK mode=blocking] Q: One line? [/YA-ASK]",
    ])
      expect(parseYaAskBlocks(text), text).toEqual([]);
    // The unfinished one does not swallow the next.
    expect(
      parseYaAskBlocks(
        `[YA-ASK mode=blocking]\nQ: Lost?\n${block("async", "Q: Kept?")}`,
      ),
    ).toMatchObject([{ mode: "async", title: "Kept?" }]);
  });

  it("numbers the blocks of a message across its text", () => {
    expect(
      yaAskBlocksInContent([
        { type: "text", text: block("async", "Q: First?") },
        { type: "tool_use", name: "Bash" },
        { type: "text", text: block("blocking", "Q: Second?") },
      ]).map(({ title }) => title),
    ).toEqual(["First?", "Second?"]);
  });
});

it("asks for attention only for a blocking question nobody has answered", () => {
  const asks = (mode: "async" | "blocking" | undefined, age: number) =>
    attentionInputType({ asyncQuestions: { questions: [{ mode, age }] } });
  expect(asks("blocking", 0)).toBe("user-question");
  expect(asks("blocking", 1)).toBeUndefined();
  expect(asks("async", 0)).toBeUndefined();
  expect(asks(undefined, 0)).toBeUndefined();
  // The harness's own request decides when there is one.
  expect(
    attentionInputType({
      pendingInputType: "tool-approval",
      asyncQuestions: { questions: [{ mode: "blocking", age: 0 }] },
    }),
  ).toBe("tool-approval");
});
