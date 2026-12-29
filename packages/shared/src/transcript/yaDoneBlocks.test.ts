import { describe, expect, it } from "vitest";
import {
  latestOpenDone,
  parseYaDoneBlocks,
  yaDoneBlocksInContent,
  yaDoneKey,
} from "./yaDoneBlocks.js";

const block = (scope: string, body: string) =>
  `[YA-DONE scope=${scope}]\n${body}\n[/YA-DONE]`;

describe("parseYaDoneBlocks", () => {
  it("reads scope and one-line summary in order", () => {
    const text = [
      "Wrapped up.",
      "",
      block("step", "Summary: Finished phase 1\nwith unit tests."),
      "",
      block("all", "Summary:   All checks   green.  "),
    ].join("\r\n");
    expect(parseYaDoneBlocks(text)).toEqual([
      { scope: "step", summary: "Finished phase 1 with unit tests." },
      { scope: "all", summary: "All checks green." },
    ]);
  });

  it("ignores blocks inside code fences, inline code, quotes, or indented code", () => {
    const shown = block("all", "Summary: Example only");
    for (const text of [
      `\`\`\`text\n${shown}\n\`\`\``,
      `~~~~\n~~~\n${shown}\n~~~~`,
      "End with `[YA-DONE scope=all]` and `[/YA-DONE]`.",
      shown.replace(/^/gm, "> "),
      shown.replace(/^/gm, "    "),
    ])
      expect(parseYaDoneBlocks(text), text).toEqual([]);
    expect(
      parseYaDoneBlocks(
        `\`\`\`\n${shown}\n\`\`\`\n${block("all", "Summary: Real outcome")}`,
      ),
    ).toEqual([{ scope: "all", summary: "Real outcome" }]);
  });

  it("lets the message end close a block and the summary be missing", () => {
    for (const [text, summary] of [
      ["Finished.\n\n[YA-DONE scope=all]", ""],
      ["[YA-DONE scope=all]\n\n", ""],
      [block("all", ""), ""],
      ["[YA-DONE scope=all]\nSummary: Checks\ngreen.\n", "Checks green."],
    ] as const)
      expect(parseYaDoneBlocks(text), text).toEqual([
        { scope: "all", summary },
      ]);
  });

  it("drops malformed or unclosed blocks without swallowing later ones", () => {
    for (const text of [
      block("done", "Summary: Invalid scope"),
      block("all", "No summary label"),
      "[YA-DONE]\nSummary: Missing scope\n[/YA-DONE]",
      "[YA-DONE scope=all]\nSummary: Shown\n\nThen more prose.",
      "[YA-DONE scope=all]\nmarks the end.",
      "Workers finish with\n[YA-DONE scope=all]",
      "[YA-DONE scope=all]\n\nis how it ends.",
      "[YA-DONE scope=all] Summary: One line [/YA-DONE]",
    ])
      expect(parseYaDoneBlocks(text), text).toEqual([]);
    expect(
      parseYaDoneBlocks(
        `[YA-DONE scope=step]\nSummary: Lost\n${block("all", "Summary: Kept")}`,
      ),
    ).toEqual([{ scope: "all", summary: "Kept" }]);
  });

  it("extracts blocks across structured content arrays and caps summary length", () => {
    const long = "x".repeat(400);
    expect(
      yaDoneBlocksInContent([
        { type: "text", text: block("step", `Summary: ${long}`) },
        { type: "tool_use", name: "Bash" },
        { type: "text", text: block("all", "Summary: Done") },
      ]),
    ).toEqual([
      { scope: "step", summary: "x".repeat(300) },
      { scope: "all", summary: "Done" },
    ]);
  });
});

it("keys and filters latestOpenDone to age === 0 only", () => {
  const current = {
    scope: "all" as const,
    summary: "Shipped",
    messageId: "m1",
    age: 0,
  };
  expect(yaDoneKey(current)).toBe("ya-done:m1:all");
  expect(latestOpenDone({ latestDone: current })).toEqual(current);
  expect(
    latestOpenDone({ latestDone: { ...current, age: 1 } }),
  ).toBeUndefined();
  expect(latestOpenDone(undefined)).toBeUndefined();
});
