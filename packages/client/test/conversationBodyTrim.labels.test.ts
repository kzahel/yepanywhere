// @vitest-environment node
import { describe, expect, it } from "vitest";
import { trimConversationBodies } from "@yep-anywhere/shared/transcript/conversationBodyTrim";
import { displayFixtures } from "../src/components/renderers/tools/__fixtures__/displayFixtures";
import type { Message } from "../src/types";
import { conversationViews } from "./utils/conversationBodyTrimParity";

interface Call {
  tool: string;
  input: unknown;
  result: unknown;
}

const matches = Array.from(
  { length: 60 },
  (_, index) => `src/a${index}.ts:${index}:one of many lines`,
).join("\n");
const exited = (code: number) =>
  `Wall time: 3.5 seconds\nProcess exited with code ${code}\nOutput:\n${matches}`;

/** Long forms of a field that a label could read something different from. */
const LONG_FORMS: Record<string, (text: string) => string> = {
  lines: (text) => `${text}\n${matches}`,
  words: (text) => `${text} ${"word ".repeat(700)}`,
  url: () => `https://example.org/${"segment/".repeat(60)}end`,
  path: () => `/repo/${"directory/".repeat(130)}report.md`,
  "far path": () =>
    `rg ${"-e term ".repeat(80)}/repo/${"deep/".repeat(130)}report.md`,
  skill: () => `cat /repo/${"directory/".repeat(130)}example/SKILL.md`,
  success: () => exited(0),
  failure: () => exited(7),
};

/** Fields the display fixtures leave out although a provider can send them. */
const EXTRA_CALLS: Record<string, Call> = {
  "Bash.described": {
    tool: "Bash",
    input: { command: "ls", description: "List" },
    result: { stdout: "a", stderr: "b" },
  },
  "WriteStdin.streams": {
    tool: "WriteStdin",
    input: { session_id: 1, chars: "", cmd: "ls" },
    result: { stdout: "a", stderr: "b" },
  },
  "Exec.script": {
    tool: "Exec",
    input: { calls: [{ toolName: "exec_command", input: { cmd: "ls" } }] },
    result: "ok",
  },
  "Web.page": {
    tool: "Web",
    input: { open: [{ ref_id: "r" }] },
    result: { pages: [{ title: "t", url: "https://a.org", totalLines: 30 }] },
  },
  "mcp.unknown": {
    tool: "mcp__crm__sync",
    input: { path: "a", note: "b" },
    result: { note: "c" },
  },
};

function textPaths(value: unknown, path: string[] = []): string[][] {
  if (typeof value === "string") return [path];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, nested]) =>
    textPaths(nested, [...path, key]),
  );
}

function replaceText(
  value: unknown,
  [key, ...rest]: string[],
  replace: (text: string) => string,
): unknown {
  if (key === undefined) return replace(value as string);
  const copy = (
    Array.isArray(value) ? [...value] : { ...(value as object) }
  ) as Record<string, unknown>;
  copy[key] = replaceText(copy[key], rest, replace);
  return copy;
}

function* lengthened(call: Call): Generator<[string, Call]> {
  for (const side of ["input", "result"] as const)
    for (const path of textPaths(call[side]))
      for (const [form, replace] of Object.entries(LONG_FORMS))
        yield [
          `${side}.${path.join(".")} as ${form}`,
          { ...call, [side]: replaceText(call[side], path, replace) },
        ];
}

function* deliveries({ result }: Call): Generator<[string, object, object]> {
  const isBody = typeof result === "string" || Array.isArray(result);
  if (isBody) yield ["body only", { content: result }, {}];
  for (const content of ["ok", matches, exited(3)])
    yield [
      `structured beside ${content.slice(0, 9)}`,
      { content },
      { toolUseResult: result },
    ];
}

describe("activity labels of trimmed calls", () => {
  const calls = [
    ...Object.entries(displayFixtures).flatMap(([tool, variants]) =>
      Object.entries(variants as Record<string, Omit<Call, "tool">>).map(
        ([variant, call]) => [`${tool}.${variant}`, { ...call, tool }] as const,
      ),
    ),
    ...Object.entries(EXTRA_CALLS),
  ];

  it("read as the complete call does, whichever field is long", () => {
    const changed: string[] = [];
    let trimmedCount = 0;
    for (const [id, base] of calls)
      for (const [field, call] of lengthened(base))
        for (const [delivery, block, extra] of deliveries(call)) {
          const window = [
            { id: "u", role: "user", content: "go" },
            {
              id: "a",
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "t",
                  name: call.tool,
                  input: call.input,
                },
              ],
            },
            {
              id: "r",
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "t", ...block }],
              ...extra,
            },
          ] as unknown as Message[];
          const { messages, trimmedMessageIds } =
            trimConversationBodies(window);
          if (trimmedMessageIds.size === 0) continue;
          trimmedCount += 1;
          const [full, trimmed] = [window, messages].map(
            (side) => conversationViews([...side], "claude").labels,
          );
          if (JSON.stringify(full) !== JSON.stringify(trimmed))
            changed.push(`${id} ${field}, ${delivery}`);
        }
    expect(changed).toEqual([]);
    expect(trimmedCount).toBeGreaterThan(1000);
  });
});
