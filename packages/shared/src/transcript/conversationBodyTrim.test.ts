import { describe, expect, it } from "vitest";
import { trimConversationBodies } from "./conversationBodyTrim.js";
import { withoutTrimFacts } from "./trimFacts.js";
import { isThinkingCut, mayBeTrimmedInput } from "./trimmedBody.js";

type Fields = Record<string, unknown>;

/** Text that once made a scan restart from each of its repeated parts. */
const REPEATED = {
  "blank lines": "\n",
  "blank lines after an exit": "Process exited with code 0\nOutput:\n\n",
  spaces: " ",
  "indented lines": "\n ",
  "unfinished headers": "\nOutput: x",
  "unfinished sessions": "session \n",
  "link punctuation": ")",
  "open usage tags": "<usage>",
  "open command tags": "<command-name>",
  "closed caveats": "<local-command-caveat></local-command-caveat>",
  "open notification tags": "<summary>",
  slashes: "/",
  quotes: "'",
};

function windows(text: string): Record<string, Fields[]> {
  const call = (name: string, input: unknown, result: Fields, extra = {}) => [
    {
      id: "a",
      role: "assistant",
      content: [{ type: "tool_use", id: "t", name, input }],
    },
    {
      id: "r",
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t", ...result }],
      ...extra,
    },
  ];
  const prefixed = (prefix: string) => ({ content: `${prefix}${text}x` });
  return {
    poll: call("WriteStdin", { session_id: 1 }, prefixed("")),
    "structured poll": call("WriteStdin", {}, prefixed("session"), {
      toolUseResult: { stdout: `Wall time${text}` },
    }),
    command: call("Bash", { command: `cat /${text}x` }, prefixed("session")),
    "failed command": call(
      "Bash",
      { command: "x" },
      { ...prefixed("Exit code"), is_error: true },
    ),
    link: call("Read", { file_path: "/a" }, prefixed("http://localhost/")),
    patch: call(
      "Edit",
      { _rawPatch: `*** Update File: a${text}b\r` },
      prefixed(""),
    ),
    agent: call("Task", {}, prefixed("agentId: a\n")),
    script: call(
      "Exec",
      { calls: [{ toolName: "exec_command", input: { cmd: `cat /${text}` } }] },
      prefixed(""),
    ),
    prompt: [{ id: "u", role: "user", content: `${text}x` }],
    notification: [
      {
        id: "u",
        role: "user",
        content: `<task-notification>${text}</task-notification>`,
      },
    ],
    "local output": [
      {
        id: "s",
        type: "system",
        subtype: "local_command",
        content: `<local-command-stdout>\u001b[${text}</local-command-stdout>`,
      },
    ],
    recap: [
      { id: "s", type: "system", subtype: "away_summary", content: `${text}x` },
    ],
  };
}

describe("trimConversationBodies", () => {
  // At the first size a quadratic scan takes seconds, so it fails here instead
  // of holding the suite for hours at the second.
  it.each([48_000, 1_000_000])(
    "scans %i hostile characters in linear time",
    (size) => {
      const slow: string[] = [];
      for (const [name, unit] of Object.entries(REPEATED)) {
        const text = unit.repeat(Math.ceil(size / unit.length));
        for (const [place, window] of Object.entries(windows(text))) {
          const startedAt = performance.now();
          trimConversationBodies(window);
          const elapsed = performance.now() - startedAt;
          if (elapsed > 500)
            slow.push(`${name} in ${place}: ${Math.round(elapsed)} ms`);
        }
        if (slow.length > 0) break;
      }
      expect(slow).toEqual([]);
    },
    // The 500 ms limit above is the subject; this only bounds the sum. CI took
    // 2,379-4,933 ms when it passed and over the 5,000 ms default in run
    // 51333527051, so allow 3x that.
    15_000,
  );

  const output = "one of many lines\n".repeat(40);
  const failed = `Process exited with code 8\nOutput:\n${output}`;
  it.each([
    ["the raw copy", "WriteStdin", failed, { stdout: output, exitCode: 0 }],
    ["the shown copy", "WriteStdin", output, { stdout: failed, exitCode: 0 }],
    [
      "a list of raw blocks",
      "WriteStdin",
      [{ type: "text", text: failed }],
      { stdout: output, exitCode: 0 },
    ],
    ["a command's text", "Bash", failed, { stdout: output, exitCode: 0 }],
    [
      "a reported task",
      "TaskOutput",
      output,
      { retrieval_status: "success", task: { output, exitCode: 7 } },
    ],
    [
      "one of several tasks",
      "TaskOutput",
      output,
      {
        tasks: [
          { output, exitCode: 0 },
          { output, exitCode: 7 },
        ],
      },
    ],
  ])(
    "keeps both copies when only %s of a %s result failed",
    (_where, name, content, toolUseResult) => {
      const window = [
        { id: "a", content: [{ type: "tool_use", id: "t", name, input: {} }] },
        {
          id: "r",
          content: [{ type: "tool_result", tool_use_id: "t", content }],
          toolUseResult,
        },
      ].map((message, index) => ({
        role: index === 0 ? "assistant" : "user",
        ...message,
      }));
      expect(trimConversationBodies(window).messages).toBe(window);
      // The same call without the failure is trimmed.
      const succeeded = JSON.parse(
        JSON.stringify(window).replaceAll(/code 8|:7/g, (exit) =>
          exit === ":7" ? ":0" : "code 0",
        ),
      ) as typeof window;
      expect([...trimConversationBodies(succeeded).trimmedMessageIds]).toEqual([
        "r",
      ]);
    },
  );

  it("keeps a result whole when its two structured copies could disagree", () => {
    const stdout = "a line\n".repeat(400);
    const window = [
      {
        id: "a",
        role: "assistant",
        content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }],
      },
      {
        id: "r",
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t", content: stdout }],
        toolUseResult: { stdout, exitCode: 0 },
        tool_use_result: { stdout, exit_code: 8 },
      },
    ];
    expect(trimConversationBodies(window).messages).toBe(window);
  });

  it("marks a shortened thought itself, however little of it is left", () => {
    const thought = (id: string, thinking: string, signature?: string) => ({
      id,
      role: "assistant",
      content: [{ type: "thinking", thinking, signature }],
    });
    const { messages } = trimConversationBodies([
      thought("short", `${" ".repeat(350)}Review thought.`),
      thought("barely", `    ${"a".repeat(77)}`, "s".repeat(500)),
      thought("whole", "Unchanged.", "s".repeat(500)),
      thought("newer", "x"),
      thought("newest", "y"),
    ]);
    const cut = messages.map(({ content }) => isThinkingCut(content[0]!));
    expect(cut).toEqual([true, true, false, false, false]);
  });

  it("drops facts and markers that a provider sent", () => {
    const PRIVATE = Symbol("private");
    const forged = Object.defineProperty(
      {
        id: "r",
        role: "user",
        _bodyTrimmed: true,
        message: {
          content: [
            { type: "text", text: "a", _trimmedOutput: { lineCount: 1 } },
            { type: "tool_result", tool_use_id: "t", content: "b" },
          ],
        },
        content: [
          { type: "text", text: "a", _trimmedOutput: { lineCount: 9 } },
        ],
      },
      PRIVATE,
      { value: "kept" },
    );
    const { messages, trimmedMessageIds } = trimConversationBodies([forged]);
    expect(trimmedMessageIds.size).toBe(0);
    expect(messages).toEqual([
      {
        id: "r",
        role: "user",
        message: {
          content: [
            { type: "text", text: "a" },
            { type: "tool_result", tool_use_id: "t", content: "b" },
          ],
        },
        content: [{ type: "text", text: "a" }],
      },
    ]);
    expect(Reflect.get(messages[0] as object, PRIVATE)).toBe("kept");
    const clean = messages[0] as object;
    expect(withoutTrimFacts(clean)).toBe(clean);
  });
});

describe("mayBeTrimmedInput", () => {
  const long = (end: string) => `make && cat ${"part ".repeat(400)}${end}`;
  const inputs: [string, (end: string) => Fields][] = [
    ["Bash", (end) => ({ command: long(end), cwd: "/repo" })],
    ["Write", (end) => ({ file_path: "/repo/a.ts", content: long(end) })],
    ["Exec", (end) => ({ cmd: long(end), calls: [{ input: { cmd: end } }] })],
    ["unknown_tool", (end) => ({ note: long(end), flag: true })],
  ];

  it.each(inputs)(
    "recognizes what trimming left of a %s call",
    (name, input) => {
      const kept = trimmedInput(name, input("end"));
      expect(kept).not.toEqual(input("end"));
      expect(mayBeTrimmedInput(kept, input("end"))).toBe(true);
      expect(mayBeTrimmedInput(input("end"), kept)).toBe(false);
    },
  );

  it("tells inputs apart by everything that was kept", () => {
    const kept = trimmedInput("Bash", { command: long("a"), cwd: "/repo" });
    for (const other of [
      { command: long("a"), cwd: "/other" },
      { command: `cd x && ${long("a")}`, cwd: "/repo" },
      { command: long("a"), cwd: "/repo", login: true },
      { command: long("a") },
      long("a"),
    ])
      expect(mayBeTrimmedInput(kept, other)).toBe(false);
  });
});

function trimmedInput(name: string, input: Fields): unknown {
  const [call] = trimConversationBodies([
    {
      id: "a",
      role: "assistant",
      content: [{ type: "tool_use", id: "t", name, input }],
    },
    {
      id: "r",
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }],
    },
  ]).messages;
  return (call?.content[0] as Fields | undefined)?.input;
}
