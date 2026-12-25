import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialAcliFormat } from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import {
  AntigravityLogProjection,
  antigravityUnreadableRecord,
  antigravityLogLines,
  parseAntigravityLogHead,
  parseAntigravityLogRecord,
  projectAntigravityLog,
  type AntigravityLogRecord,
} from "../../src/sessions/antigravity-log-projection.js";
import { normalizeAntigravityLogToolCall } from "../../src/sessions/antigravity-tool-calls.js";
import type { Message } from "../../src/supervisor/types.js";
import { agyClippedContent } from "../utils/antigravity-clipped-prompt.js";
import { writeAntigravityScaleConversation } from "../utils/antigravity-scale-log.js";

const ID = "c0ffee00-0000-4000-8000-000000000195";
const at = "2026-11-22T08:00:00Z";
const user = (step: number, text: string) => ({
  step_index: step,
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  status: "DONE",
  created_at: at,
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${at}.\n</ADDITIONAL_METADATA>`,
});
const planner = (
  step: number,
  fields: Record<string, unknown> = {},
  status = "DONE",
) => ({
  step_index: step,
  source: "MODEL",
  type: "PLANNER_RESPONSE",
  status,
  created_at: at,
  model: "gemini-3.8-flash-high",
  input_tokens: 100,
  cache_read_tokens: 0,
  output_tokens: 5,
  ...fields,
});
const calls = (...names: string[]) => ({
  tool_calls: names.map((name, i) => ({ name, args: { Path: `/p/${i}` } })),
});
const result = (step: number, status = "DONE", extra = {}) => ({
  step_index: step,
  source: "MODEL",
  type: "GENERIC",
  status,
  ...extra,
  created_at: at,
  content: `Created At: ${at}\nCompleted At: ${at}\nRESULT_${step}`,
});
const system = (
  step: number,
  type: string,
  fields: Record<string, unknown>,
) => ({
  step_index: step,
  source: "SYSTEM",
  type,
  status: "DONE",
  created_at: at,
  ...fields,
});
// Real 1.5.25 shape after a network outage: the cut-off planner keeps the
// call it began, which never runs, and agy logs each retry.
const OUTAGE = [
  user(0, "GO"),
  planner(
    1,
    {
      content: "WORKING",
      error: "stream reading error: unexpected EOF",
      tool_calls: [{ name: "update_steps", args: { steps: [] } }],
    },
    "ERROR",
  ),
  system(2, "ERROR_MESSAGE", {
    error: "API error (attempt 1): stream reading error: unexpected EOF",
  }),
  system(3, "ERROR_MESSAGE", {
    error: "API error (attempt 2): transport error (Unavailable, HTTP 502)",
  }),
  user(4, "CONTINUE"),
];
const wrap = (text: string) =>
  `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n${text}\n</SYSTEM_MESSAGE>`;

async function* chunks(bytes: Buffer, size = 7) {
  for (let i = 0; i < bytes.length; i += size)
    yield bytes.subarray(i, i + size);
}

type Line = Record<string, unknown> | string | Buffer;
const bytesOf = (line: Line) =>
  Buffer.isBuffer(line)
    ? line
    : Buffer.from(typeof line === "string" ? line : JSON.stringify(line));

async function project(
  records: Line[],
  options: { ownerLive?: boolean; tail?: Line } = {},
) {
  const bytes = Buffer.concat(
    [...records.flatMap((line) => [bytesOf(line), Buffer.from("\n")])].concat(
      options.tail === undefined ? [] : [bytesOf(options.tail)],
    ),
  );
  const result = await projectAntigravityLog(
    antigravityLogLines(chunks(bytes)),
    {
      conversationId: ID,
      ownerLive: options.ownerLive ?? false,
    },
  );
  // The projection reports its own throws as unknown; none may happen here.
  expect(result.status === "unknown" && result.error).toBeFalsy();
  return result;
}

/** A fixture line as the record a window passes, unreadable ones in place. */
function recordOf(line: Record<string, unknown>): AntigravityLogRecord {
  const text = JSON.stringify(line);
  const record = parseAntigravityLogRecord(text);
  if (!("unknown" in record)) return record;
  const unreadable = antigravityUnreadableRecord(text, record.unknown);
  if (!unreadable) throw new Error(record.unknown);
  return unreadable;
}

/** One line per message: its ID suffix and what it shows. */
function shown(messages: Message[]): string[] {
  return messages.map((message) => {
    const id = String(message.uuid).slice(ID.length + 1);
    const content = message.message?.content;
    const block = Array.isArray(content) ? content[0] : undefined;
    const body =
      message.type === "error"
        ? `error ${message.error}`
        : message.type === "system"
          ? `${message.subtype} ${message.compactSummaryText ?? (message.details as string[])[0]}`
          : typeof content === "string"
            ? `${message.type} ${content}`
            : block?.type === "tool_use"
              ? `call ${block.name}`
              : block?.type === "tool_result"
                ? `result ${block.is_error ? "error " : ""}${String(block.content).split("\n").at(-1)}`
                : `thinking ${block?.thinking}`;
    return `${id} ${body}${message.orphanedToolUseIds ? " (interrupted)" : ""}`;
  });
}

/** Splitting the log into two windows at any record changes no message. */
function expectEverySplitMatches(
  records: AntigravityLogRecord[],
  all: Message[],
) {
  for (let start = 1; start < records.length; start++) {
    // Context before: from the last record that is not GENERIC (an
    // unreadable GENERIC is still one, as its head says).
    const generic = (record: AntigravityLogRecord) =>
      record.type === "GENERIC" ||
      (record.type === "UNREADABLE" && record.generic);
    let from = start - 1;
    while (from > 0 && generic(records[from]!)) from--;
    const before = new AntigravityLogProjection(ID);
    for (const record of records.slice(0, start)) before.add(record);
    // Lookahead after the earlier window, while one of its groups is open.
    for (
      let next = start;
      before.awaitingGroup && next < records.length;
      next++
    )
      before.observe(records[next]!);
    const after = new AntigravityLogProjection(ID);
    for (const record of records.slice(from, start)) after.observe(record);
    for (const record of records.slice(start)) after.add(record);
    const first = before.finish({ ownerLive: false });
    const second = after.finish({ ownerLive: false });
    expect(first.status === "known" && second.status === "known").toBe(true);
    if (first.status === "known" && second.status === "known")
      expect([...first.messages, ...second.messages]).toEqual(all);
  }
}

describe("Antigravity log projection", () => {
  // Review round 3 finding 1: agy clips a long prompt in its log. Each of
  // these made the whole log unknown before.
  it.each([
    ["inside the request", "x".repeat(262_144), true],
    ["inside a three-byte character's request", "€".repeat(200_000), true],
    ["inside the closing marker", "x".repeat(191_980), true],
    ["inside the metadata, the request whole", "x".repeat(191_900), false],
  ])("shows a prompt agy clipped %s as its beginning", (_where, text, cut) => {
    const wrapped = user(2, text).content;
    const content = agyClippedContent(wrapped);
    expect(content).not.toBe(wrapped);
    const record = parseAntigravityLogRecord(
      JSON.stringify({ ...user(2, text), content }),
    );
    expect(record).toMatchObject({ type: "USER_INPUT", step: 2 });
    const kept = (record as { text: string }).text;
    expect(text.startsWith(kept)).toBe(true);
    expect(kept.length).toBeGreaterThan(cut ? 60_000 : text.length - 1);
    expect((record as { clipped?: number }).clipped !== undefined).toBe(cut);
  });

  // Review round 4 finding 1: a paste that quotes the wrapper's close.
  // The first made the record unknown (a stopped read fell to
  // session/load); the second lost DO_NOT_DROP and the notice silently.
  it.each([
    "PASTED_SNIPPET\n</USER_REQUEST>\nremaining in the actual paste\n",
    "PASTE_START\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nDO_NOT_DROP",
  ])(
    "shows a clipped paste that quotes the request's close whole, with the notice (%j)",
    (head) => {
      const text = `${head}${"x".repeat(262_144)}`;
      const record = parseAntigravityLogRecord(
        JSON.stringify({
          ...user(2, text),
          content: agyClippedContent(user(2, text).content),
        }),
      ) as { text: string; clipped?: number };
      expect(record).toMatchObject({ type: "USER_INPUT" });
      expect(record.text.startsWith(head)).toBe(true);
      expect(text.startsWith(record.text)).toBe(true);
      expect(record.text.length).toBeGreaterThan(190_000);
      expect(record.clipped).toBeGreaterThan(0);
      // An unclipped prompt quoting the close keeps it too: the last close
      // is the real one.
      expect(
        parseAntigravityLogRecord(JSON.stringify(user(2, `${head}tail`))),
      ).toMatchObject({ text: `${head}tail` });
    },
  );

  it.each([
    [
      "a clip at another length",
      (content: string) => {
        const mark = content.indexOf("\n<truncated");
        return content.slice(0, mark - 100_000) + content.slice(mark);
      },
    ],
    ["another notice", (content: string) => content.replace("NOTE:", "Note:")],
    [
      "no request opening",
      (content: string) => content.replace("<USER_REQUEST>\n", "<REQUEST>\n"),
    ],
  ])("still calls a clipped prompt in %s unknown", (_shape, alter) => {
    const content = alter(
      agyClippedContent(user(2, "x".repeat(262_144)).content),
    );
    expect(
      parseAntigravityLogRecord(
        JSON.stringify({ ...user(2, "x".repeat(262_144)), content }),
      ),
    ).toHaveProperty("unknown");
  });

  it("shows a clipped prompt's notice in the projection", async () => {
    const content = agyClippedContent(user(0, "y".repeat(262_144)).content);
    const projection = new AntigravityLogProjection(ID);
    projection.add(
      parseAntigravityLogRecord(
        JSON.stringify({ ...user(0, "y"), content }),
      ) as AntigravityLogRecord,
    );
    const result = projection.finish({ ownerLive: false });
    if (result.status !== "known") throw Error("unknown");
    const [message] = result.messages;
    expect(String(message!.message!.content)).toMatch(
      /^y{1000}[\s\S]*\n\n\[agy logged only the beginning of this prompt; it left out the last \d+ bytes\.\]$/,
    );
  });

  it.each([
    {
      name: "a turn with thinking, text and a complete group, across a skipped step",
      records: [
        user(0, "HELLO"),
        planner(1, {
          thinking: "THINK",
          content: "TEXT",
          ...calls("read_file", "run_command"),
        }),
        result(2),
        result(3, "ERROR", { error: "boom" }),
        planner(5, { content: "DONE" }),
      ],
      expected: [
        "step-0 user HELLO",
        "step-1:thinking thinking THINK",
        "step-1:text assistant TEXT",
        "step-1:tool-0:call call Read",
        "step-1:tool-1:call call run_command",
        "step-1:tool-0:result result RESULT_2",
        "step-1:tool-1:result result error RESULT_3",
        "step-5:text assistant DONE",
      ],
    },
    {
      name: "a running background task, its wake and a checkpoint",
      records: [
        user(0, "BG"),
        planner(1, calls("run_command")),
        {
          ...result(2, "RUNNING"),
          content: `Created At: ${at}\nTool is running as a background task with task id: ${ID}/task-2`,
        },
        planner(3, { content: "LAUNCHED" }),
        system(4, "SYSTEM_MESSAGE", {
          content: wrap(
            `[Message] sender=${ID}/task-2 content=Task id "${ID}/task-2" finished with result:`,
          ),
        }),
        planner(5, { content: "WOKE" }),
        user(6, "NEXT"),
        system(7, "SYSTEM_MESSAGE", {
          content: wrap("Reminder: work efficiently."),
        }),
        system(8, "CHECKPOINT", {
          input_tokens: 1,
          cache_read_tokens: 0,
          output_tokens: 1,
          content: "SUMMARY",
        }),
      ],
      expected: [
        "step-0 user BG",
        "step-1:tool-0:call call run_command",
        `step-1:tool-0:result result Tool is running as a background task with task id: ${ID}/task-2`,
        "step-3:text assistant LAUNCHED",
        `step-4 informational [Message] sender=${ID}/task-2 content=Task id "${ID}/task-2" finished with result:`,
        "step-5:text assistant WOKE",
        "step-6 user NEXT",
        "step-8 compact_boundary SUMMARY",
      ],
    },
    {
      name: "a cancel on 1.5.13: partial text DONE, then ERROR_MESSAGE",
      records: [
        user(0, "C"),
        { ...planner(1, { content: "PARTIAL " }), input_tokens: undefined },
        system(2, "ERROR_MESSAGE", {
          error: "The stream was interrupted.",
          content: "Error: The stream was interrupted.",
        }),
      ],
      expected: [
        "step-0 user C",
        "step-1:text assistant PARTIAL ",
        "step-2 error The stream was interrupted.",
      ],
    },
    {
      name: "a cancel on 1.5.14: partial text ERROR with its error",
      records: [
        user(0, "C"),
        planner(
          1,
          { content: "PARTIAL ", error: "context canceled by user" },
          "ERROR",
        ),
        system(2, "ERROR_MESSAGE", {
          error: "API error (attempt 1): context canceled by user",
        }),
      ],
      expected: [
        "step-0 user C",
        "step-1:text assistant PARTIAL ",
        "step-2 error API error (attempt 1): context canceled by user",
      ],
    },
    {
      name: "a cancel on 1.6.1: partial text ERROR with its error_code",
      records: [
        user(0, "C"),
        planner(
          1,
          {
            content: "PARTIAL ",
            error: "context canceled by user",
            error_code: 2,
          },
          "ERROR",
        ),
        user(2, "D"),
      ],
      expected: [
        "step-0 user C",
        "step-1:text assistant PARTIAL ",
        "step-1:error error context canceled by user",
        "step-2 user D",
      ],
    },
    {
      name: "a cancel on 1.5.28: partial thinking/text/calls CANCELED, then next turn",
      records: [
        user(0, "C"),
        planner(
          1,
          {
            thinking: "THOUGHT",
            content: "PARTIAL",
            ...calls("read_file"),
          },
          "CANCELED",
        ),
        user(2, "Continue"),
      ],
      expected: [
        "step-0 user C",
        "step-1:thinking thinking THOUGHT",
        "step-1:text assistant PARTIAL",
        "step-1:tool-0:call call Read (interrupted)",
        "step-2 user Continue",
      ],
    },
    {
      name: "a planner error and a different error after it: both shown",
      records: [
        user(0, "C"),
        planner(1, { error: "Original error" }, "ERROR"),
        system(2, "ERROR_MESSAGE", { error: "Different error" }),
      ],
      expected: [
        "step-0 user C",
        "step-1:error error Original error",
        "step-2 error Different error",
      ],
    },
    {
      name: "a stream cut off mid-call by an outage on 1.5.25, then retries",
      records: OUTAGE,
      expected: [
        "step-0 user GO",
        "step-1:text assistant WORKING",
        "step-1:tool-0:call call update_steps (interrupted)",
        "step-2 error API error (attempt 1): stream reading error: unexpected EOF",
        "step-3 error API error (attempt 2): transport error (Unavailable, HTTP 502)",
        "step-4 user CONTINUE",
      ],
    },
    {
      name: "a planner's error with no ERROR_MESSAGE after it",
      records: [
        user(0, "C"),
        planner(1, { content: "", error: "quota refused" }, "ERROR"),
        user(2, "NEXT"),
      ],
      expected: [
        "step-0 user C",
        "step-1:error error quota refused",
        "step-2 user NEXT",
      ],
    },
    {
      name: "a group cut short, then the next turn (a Deny result ends its turn)",
      records: [
        planner(4, calls("write_file", "edit_file", "edit_file")),
        result(5, "ERROR", { error: "denied" }),
        user(8, "NEXT"),
      ],
      expected: [
        "step-4:tool-0:call call write_file",
        "step-4:tool-1:call call edit_file (interrupted)",
        "step-4:tool-2:call call edit_file (interrupted)",
        "step-4:tool-0:result result error RESULT_5",
        "step-8 user NEXT",
      ],
    },
    {
      name: "an interior missing result",
      records: [
        planner(0, calls("read_file", "read_file", "read_file")),
        result(1),
        result(3),
        planner(4, { content: "AFTER" }),
      ],
      expected: [
        "step-0:tool-0:call call Read",
        "step-0:tool-1:call call Read (interrupted)",
        "step-0:tool-2:call call Read",
        "step-0:tool-0:result result RESULT_1",
        "step-0:tool-2:result result RESULT_3",
        "step-4:text assistant AFTER",
      ],
    },
    {
      name: "an unterminated last line is not a record yet, even mid-character",
      records: [user(0, "A")],
      tail: Buffer.from([
        ...Buffer.from('{"step_index":1,"content":"'),
        0xe2,
        0x82,
      ]),
      expected: ["step-0 user A"],
    },
    {
      name: "user text keeps literal tags, and settings changes are dropped",
      records: [
        {
          ...user(0, "x"),
          content: `<USER_REQUEST>\nsay </USER_REQUEST> and <SYSTEM_MESSAGE> \u20ac\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${at}.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting.\n</USER_SETTINGS_CHANGE>`,
        },
      ],
      expected: ["step-0 user say </USER_REQUEST> and <SYSTEM_MESSAGE> \u20ac"],
    },
  ])("$name", async ({ records, tail, expected }) => {
    const projected = await project(records, { tail });
    expect(projected.status).toBe("known");
    if (projected.status === "known")
      expect(shown(projected.messages)).toEqual(expected);
  });

  it("shows a tool's output without the time lines agy puts before it", async () => {
    const projected = await project([
      planner(0, calls("run_command")),
      {
        ...result(1),
        content: `Created At: ${at}\nCompleted At: ${at}\nCreated At: ${at}\nCompleted At: ${at}\nexit 0\nCreated At: kept`,
      },
    ]);
    expect(
      projected.status === "known" && projected.messages[1]!.message!.content,
    ).toEqual([
      expect.objectContaining({ content: "exit 0\nCreated At: kept" }),
    ]);
    // Output that itself begins with those labels, not native times, stays.
    const text = "Created At: the top of the file\nCompleted At: soon\nbody";
    const literal = await project([
      planner(0, calls("run_command")),
      { ...result(1), content: text },
    ]);
    expect(
      literal.status === "known" && literal.messages[1]!.message!.content,
    ).toEqual([expect.objectContaining({ content: text })]);
  });

  it.each([0, 1, -1])(
    "projects a DONE command with exit code %i",
    async (exit_code) => {
      const content = `Command exited with code ${exit_code}.`;
      const projected = await project([
        planner(0, calls("run_command")),
        {
          ...result(1, "DONE", { exit_code }),
          content: `Created At: ${at}\n${content}`,
        },
      ]);
      expect(
        projected.status === "known" && projected.messages[1],
      ).toMatchObject({
        timestamp: at,
        message: {
          content: [{ type: "tool_result", content, is_error: false }],
        },
      });
    },
  );

  it("shows a call refused for its arguments as an error result", async () => {
    const content = "Error invalid tool call: invalid arguments";
    const projected = await project([
      planner(0, calls("run_command")),
      { ...result(1, "INVALID", { error: "invalid arguments" }), content },
    ]);
    expect(projected.status === "known" && projected.messages[1]).toMatchObject(
      {
        message: {
          content: [{ type: "tool_result", content, is_error: true }],
        },
      },
    );
  });

  it("shows invalid or misplaced exit codes as unreadable records", async () => {
    const invalidCodes = ["1", 1.5, null, true, Number.MAX_SAFE_INTEGER + 1];
    const projected = await project([
      planner(0, calls(...invalidCodes.map(() => "run_command"))),
      ...invalidCodes.map((exit_code, index) =>
        result(index + 1, "DONE", { exit_code }),
      ),
      { ...user(invalidCodes.length + 1, "A"), exit_code: 0 },
    ]);
    expect(
      projected.status === "known" &&
        shown(projected.messages).slice(invalidCodes.length),
    ).toEqual([
      ...['"1"', "number", "null", "boolean", "number"].map(
        (value, index) =>
          `step-0:tool-${index}:result result error This result cannot be shown: YA cannot read its record in Antigravity's log (GENERIC at step ${index + 1} has ${value} for exit_code).`,
      ),
      `step-${invalidCodes.length + 1} informational Why: USER_INPUT at step ${invalidCodes.length + 1} has an unrecognized field "exit_code".`,
    ]);
  });

  it.each([
    [{ exit_code: 0 }, undefined],
    [{ error: "failed", exit_code: -1 }, "failed"],
    [{ exit_code: Number.MAX_SAFE_INTEGER, error: "failed" }, "failed"],
  ] as const)(
    "reads the timestamp after a command exit code (%j)",
    (fields, error) => {
      const head = JSON.stringify(result(1, "ERROR", fields)).split(
        '"content":',
        1,
      )[0]!;
      expect(parseAntigravityLogHead(head)).toMatchObject({
        type: "GENERIC",
        createdAt: at,
        ...(error === undefined ? {} : { error }),
      });
      expect(antigravityUnreadableRecord(head, "invalid body")).toMatchObject({
        type: "UNREADABLE",
        generic: true,
        createdAt: at,
      });
    },
  );

  it.each([
    '"exit_code":9007199254740992',
    '"exit_code":10000000000000000',
    '"exit_code":1.5',
    '"error":"failed","exit_code":null',
    '"exit_code":0,"exit_code":1',
    '"exit_code":0,"error":"failed","exit_code":1',
  ])("rejects a malformed exit code in the head (%s)", (fields) => {
    const line = JSON.stringify(result(1, "ERROR")).replace(
      '"created_at":',
      `${fields},"created_at":`,
    );
    expect(parseAntigravityLogHead(line)).toBeUndefined();
  });

  it("reads the timestamp after an error code (1.6.1)", () => {
    const head = `{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"ERROR","error":"context canceled by user","error_code":2,"created_at":"${at}",`;
    expect(parseAntigravityLogHead(head)).toMatchObject({
      type: "PLANNER_RESPONSE",
      createdAt: at,
      error: "context canceled by user",
    });
    expect(antigravityUnreadableRecord(head, "invalid body")).toMatchObject({
      createdAt: at,
    });
    for (const fields of [
      '"error":"x","error_code":1.5',
      '"error":"x","error_code":2,"error_code":3',
    ])
      expect(
        parseAntigravityLogHead(
          head.replace(
            '"error":"context canceled by user","error_code":2',
            fields,
          ),
        ),
      ).toBeUndefined();
  });

  it("rejects an exit code in a non-GENERIC head", () => {
    const line = JSON.stringify(user(1, "A")).replace(
      '"created_at":',
      '"exit_code":0,"created_at":',
    );
    expect(parseAntigravityLogHead(line)).toBeUndefined();
  });

  it("projects an outage's cut-off call and retries the same in any window split", async () => {
    const records = OUTAGE.map(
      (record) =>
        parseAntigravityLogRecord(
          JSON.stringify(record),
        ) as AntigravityLogRecord,
    );
    const whole = await project(OUTAGE);
    expect(whole.status).toBe("known");
    expectEverySplitMatches(
      records,
      whole.status === "known" ? whole.messages : [],
    );
  });

  it("leaves calls open at the end running under a live owner and interrupted once stopped", async () => {
    const records = [planner(0, calls("read_file", "run_command")), result(1)];
    const live = await project(records, { ownerLive: true });
    const stopped = await project(records);
    expect(live.status === "known" && shown(live.messages)).toEqual([
      "step-0:tool-0:call call Read",
      "step-0:tool-1:call call run_command",
      "step-0:tool-0:result result RESULT_1",
    ]);
    expect(stopped.status === "known" && shown(stopped.messages)[1]).toBe(
      "step-0:tool-1:call call run_command (interrupted)",
    );
  });

  it("closes a CANCELED or ERROR planner's unanswered calls as interrupted even under a live owner", async () => {
    const canceled = await project(
      [
        user(0, "C"),
        planner(
          1,
          { content: "PARTIAL", ...calls("read_file", "run_command") },
          "CANCELED",
        ),
      ],
      { ownerLive: true },
    );
    expect(canceled.status === "known" && shown(canceled.messages)).toEqual([
      "step-0 user C",
      "step-1:text assistant PARTIAL",
      "step-1:tool-0:call call Read (interrupted)",
      "step-1:tool-1:call call run_command (interrupted)",
    ]);

    const errored = await project(
      [
        user(0, "E"),
        planner(1, { error: "stream failed", ...calls("read_file") }, "ERROR"),
      ],
      { ownerLive: true },
    );
    expect(errored.status === "known" && shown(errored.messages)).toEqual([
      "step-0 user E",
      "step-1:tool-0:call call Read (interrupted)",
      "step-1:error error stream failed",
    ]);
  });

  it("shows a record that gained a plain field, reporting a field it does not know", async () => {
    const read = (extra: Record<string, unknown>) =>
      parseAntigravityLogRecord(
        JSON.stringify({ ...planner(1, { content: "REPLY" }), ...extra }),
      );
    // `agy` 1.6.4 puts `response_id` on every planner record.
    expect(read({ response_id: "aB3" })).toEqual(read({}));
    for (const value of ["x", 1, true, null])
      expect(read({ later_field: value })).toEqual({
        ...read({}),
        newFields: ["PLANNER_RESPONSE.later_field"],
      });
    const projected = await project([
      user(0, "A"),
      { ...planner(1, { content: "REPLY" }), later_field: "x" },
    ]);
    expect(projected.status === "known" && shown(projected.messages)).toEqual([
      "step-0 user A",
      "step-1:text assistant REPLY",
    ]);
  });

  it.each([
    { name: "a bad line", records: [user(0, "A"), "{not json", user(2, "B")] },
    { name: "an empty line", records: [user(0, "A"), "", user(2, "B")] },
    {
      name: "a step that does not increase",
      records: [user(3, "A"), user(3, "B")],
    },
    { name: "a result no group owns", records: [user(0, "A"), result(1)] },
    {
      name: "more results than calls",
      records: [planner(0, calls("read_file")), result(1), result(2)],
    },
    {
      name: "another record inside a group's steps",
      records: [
        planner(0, calls("read_file", "read_file")),
        result(1),
        user(2, "A"),
      ],
    },
    {
      name: "an unreadable record inside a group's steps",
      records: [
        planner(0, calls("read_file", "read_file")),
        result(1),
        { ...user(2, "A"), images: [] },
      ],
    },
    {
      name: "an unreadable result no group owns",
      records: [user(0, "A"), result(1, "PAUSED")],
    },
  ])("makes the log unknown on $name", async ({ records }) => {
    expect((await project(records)).status).toBe("unknown");
  });

  it.each([
    {
      name: "a shortened field",
      record: { ...user(0, "A"), truncated_fields: ["content"] },
      reason:
        'USER_INPUT at step 0 has an unrecognized field "truncated_fields"',
    },
    {
      name: "an unrecognized type",
      record: system(0, "BROWSER_STEP", { content: "x" }),
      reason: 'record type "BROWSER_STEP" at step 0',
    },
    {
      name: "an unrecognized field",
      record: { ...user(0, "A"), images: [] },
      reason: 'USER_INPUT at step 0 has an unrecognized field "images"',
    },
    {
      name: "an unexpected status",
      record: { ...user(0, "A"), status: "RUNNING" },
      reason:
        'USER_INPUT at step 0 has source "USER_EXPLICIT" and status "RUNNING"',
    },
    {
      name: "user input without a request",
      record: { ...user(0, "A"), content: "A" },
      reason: "USER_INPUT at step 0 is not a USER_REQUEST in the observed form",
    },
    {
      name: "a call without args",
      record: planner(0, { tool_calls: [{ name: "read_file" }] }),
      reason: "PLANNER_RESPONSE at step 0 has unexpected tool_calls",
    },
    {
      name: "tool_calls null",
      record: planner(0, { tool_calls: null }),
      reason: "PLANNER_RESPONSE at step 0 has null for tool_calls",
    },
    {
      name: "an inherited type name",
      record: { step_index: 0, type: "constructor", created_at: at },
      reason: 'record type "constructor" at step 0',
    },
    {
      name: "a type that is an object",
      record: { ...user(0, "A"), type: { toString: null } },
      reason: "record type object at step 0",
    },
    {
      name: "a source that is an object",
      record: { ...user(0, "A"), source: { toString: null } },
      reason: 'USER_INPUT at step 0 has source object and status "DONE"',
    },
    {
      name: "invalid UTF-8 in a complete line",
      record: (() => {
        const json = JSON.stringify(planner(0, { content: "A_B" }));
        const at = json.indexOf("A_B") + 1;
        return Buffer.concat([
          Buffer.from(json.slice(0, at)),
          Buffer.from([0xff]),
          Buffer.from(json.slice(at + 1)),
        ]);
      })(),
      reason: "a line is not valid UTF-8",
    },
    {
      name: "a system message outside its wrapper",
      record: system(0, "SYSTEM_MESSAGE", {
        content: "<SYSTEM_MESSAGE>\nx\n</SYSTEM_MESSAGE>",
      }),
      reason:
        "SYSTEM_MESSAGE at step 0 is not a SYSTEM_MESSAGE in the observed form",
    },
    {
      name: "text after a user request's known blocks",
      record: { ...user(0, "A"), content: `${user(0, "A").content}\nTRAILING` },
      reason: "USER_INPUT at step 0 is not a USER_REQUEST in the observed form",
    },
  ])(
    "shows $name as one row in its place, with the records after it",
    async ({ record, reason }) => {
      const projected = await project([record, user(1, "AFTER")]);
      expect(projected.status === "known" && shown(projected.messages)).toEqual(
        [`step-0 informational Why: ${reason}.`, "step-1 user AFTER"],
      );
    },
  );

  it("interrupts a call agy canceled when the turn stopped, in any window split", async () => {
    // Real 1.5.26 shape: an `ask_question` nobody answered before the stop.
    const records = [
      user(0, "A"),
      planner(1, { content: "TEXT", ...calls("ask_question") }),
      {
        ...result(2, "CANCELED"),
        content: `Created At: ${at}\nCompleted At: ${at}\nStep was canceled`,
      },
      user(3, "B"),
    ];
    const whole = await project(records);
    expect(whole.status === "known" && shown(whole.messages)).toEqual([
      "step-0 user A",
      "step-1:text assistant TEXT",
      "step-1:tool-0:call call ask_question (interrupted)",
      "step-3 user B",
    ]);
    // Content beyond the cancel notice is shown, as an error result.
    const partial = await project([
      records[1]!,
      { ...records[2]!, content: `Created At: ${at}\nPARTIAL` },
    ]);
    expect(partial.status === "known" && shown(partial.messages)).toEqual([
      "step-1:text assistant TEXT",
      "step-1:tool-0:call call ask_question",
      "step-1:tool-0:result result error PARTIAL",
    ]);
    expectEverySplitMatches(
      records.map(recordOf),
      whole.status === "known" ? whole.messages : [],
    );
  });

  it("shows an unreadable result as its call's result and an unreadable planner as a row covering its results, in any window split", async () => {
    const records = [
      user(0, "A"),
      planner(1, calls("read_file", "read_file")),
      result(2, "PAUSED"),
      result(3),
      // A planner YA cannot read: its calls, and so its results, are unknown.
      planner(4, { ...calls("read_file"), images: [] }),
      result(5),
      planner(6, { content: "LAST" }),
    ];
    const whole = await project(records);
    expect(whole.status === "known" && shown(whole.messages)).toEqual([
      "step-0 user A",
      "step-1:tool-0:call call Read",
      "step-1:tool-1:call call Read",
      'step-1:tool-0:result result error This result cannot be shown: YA cannot read its record in Antigravity\'s log (GENERIC at step 2 has source "MODEL" and status "PAUSED").',
      "step-1:tool-1:result result RESULT_3",
      'step-4 informational Why: PLANNER_RESPONSE at step 4 has an unrecognized field "images".',
      "step-6:text assistant LAST",
    ]);
    expectEverySplitMatches(
      records.map(recordOf),
      whole.status === "known" ? whole.messages : [],
    );
  });

  it("gives every window the messages a whole projection gives its records", async () => {
    const root = await mkdtemp(join(tmpdir(), "ya-agy-projection-"));
    try {
      const scale = await writeAntigravityScaleConversation({
        store: join(root, "antigravity-cli"),
        id: ID,
        cwd: root,
        // Every split projects the entire fixture again, so keep this
        // fixture small while forcing the interesting record boundaries.
        steps: 120,
        targetBytes: 48_000,
        checkpointEvery: 20,
        skipEvery: 29,
        interruptedGroupEvery: 35,
        interiorGapGroupEvery: 24,
        shortLog: false,
        summaries: false,
      });
      expect(scale.interruptedGroups.map((group) => group.shape)).toEqual(
        expect.arrayContaining(["suffix", "interior"]),
      );
      expect(scale.checkpoints).toBeGreaterThan(0);
      expect(scale.skipped.length).toBeGreaterThan(0);
      const records = (await readFile(scale.fullPath, "utf8"))
        .trimEnd()
        .split("\n")
        .map((line) => parseAntigravityLogRecord(line) as AntigravityLogRecord);
      const whole = await projectAntigravityLog(
        antigravityLogLines(createReadStream(scale.fullPath)),
        { conversationId: ID, ownerLive: false },
      );
      expect(whole.status).toBe("known");
      const all = whole.status === "known" ? whole.messages : [];
      expect(all.filter((m) => m.orphanedToolUseIds).length).toBe(
        scale.interruptedGroups.reduce((n, g) => n + g.omitted.length, 0),
      );
      expectEverySplitMatches(records, all);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("normalizes agy JSON-quoted tool args to canonical YA tool display contracts", () => {
    expect(
      normalizeAntigravityLogToolCall("read_file", {
        Path: '"/work/foo.ts"',
        StartLine: "10",
        EndLine: "25",
      }),
    ).toEqual({
      name: "Read",
      input: { file_path: "/work/foo.ts", offset: 10, limit: 16 },
    });

    expect(
      normalizeAntigravityLogToolCall("run_command", {
        CommandLine: '"pnpm test"',
        toolSummary: '"Run unit tests"',
        WaitMsBeforeAsync: "5000",
      }),
    ).toEqual({
      name: "Bash",
      input: { command: "pnpm test", description: "Run unit tests" },
    });

    expect(
      normalizeAntigravityLogToolCall("edit_file", {
        Path: '"/work/foo.ts"',
        Target: '"old"',
        Replacement: '"new"',
      }),
    ).toEqual({
      name: "Edit",
      input: {
        file_path: "/work/foo.ts",
        old_string: "old",
        new_string: "new",
      },
    });

    expect(
      normalizeAntigravityLogToolCall("write_file", {
        Path: '"/work/bar.ts"',
        Content: '"export const x = 1;"',
      }),
    ).toEqual({
      name: "Write",
      input: { file_path: "/work/bar.ts", content: "export const x = 1;" },
    });

    expect(
      normalizeAntigravityLogToolCall("invoke_subagent", {
        Role: '"Codebase Researcher"',
        TypeName: '"self"',
        Prompt: '"Inspect module"',
      }),
    ).toEqual({
      name: "spawn_agent",
      input: {
        description: "Codebase Researcher",
        subagent_type: "self",
        role: "self",
        prompt: "Inspect module",
      },
    });
  });

  it("normalizes ask_question calls and A1/A2 results identically across any window split", async () => {
    const questionsJson = JSON.stringify([
      {
        question: "Layout?",
        is_multi_select: false,
        options: ["Dedicated Labs tab", "Settings toggle"],
      },
      {
        question: "Keep duplicated?",
        is_multi_select: true,
        options: ["Mirror", "Camera framing"],
      },
    ]);
    const records = [
      user(0, "Help me organize tabs"),
      planner(1, {
        content: "Let's confirm:",
        tool_calls: [
          { name: "ask_question", args: { questions: questionsJson } },
        ],
      }),
      {
        ...result(2, "DONE"),
        content: `Created At: ${at}\nCompleted At: ${at}\nA1: Dedicated Labs tab\nA2: Mirror, Custom note`,
      },
      planner(3, { content: "Done" }),
    ];
    const whole = await project(records);
    expect(whole.status).toBe("known");
    if (whole.status !== "known") return;
    const callMessage = whole.messages.find(
      (m) => m.uuid === `${ID}:step-1:tool-0:call`,
    );
    expect(callMessage?.message?.content).toEqual([
      {
        type: "tool_use",
        id: `${ID}:step-1:tool-0`,
        name: "AskUserQuestion",
        input: {
          questions: [
            {
              question: "Layout?",
              header: "Q1",
              options: [
                { label: "Dedicated Labs tab", description: "" },
                { label: "Settings toggle", description: "" },
              ],
              multiSelect: false,
            },
            {
              question: "Keep duplicated?",
              header: "Q2",
              options: [
                { label: "Mirror", description: "" },
                { label: "Camera framing", description: "" },
              ],
              multiSelect: true,
            },
          ],
        },
      },
    ]);
    const resultMessage = whole.messages.find(
      (m) => m.uuid === `${ID}:step-1:tool-0:result`,
    );
    expect(resultMessage?.toolUseResult).toEqual({
      questions: [
        {
          question: "Layout?",
          header: "Q1",
          options: [
            { label: "Dedicated Labs tab", description: "" },
            { label: "Settings toggle", description: "" },
          ],
          multiSelect: false,
        },
        {
          question: "Keep duplicated?",
          header: "Q2",
          options: [
            { label: "Mirror", description: "" },
            { label: "Camera framing", description: "" },
          ],
          multiSelect: true,
        },
      ],
      answers: {
        "Layout?": "Dedicated Labs tab",
        "Keep duplicated?": ["Mirror", "Custom note"],
      },
    });
    expectEverySplitMatches(records.map(recordOf), whole.messages);
  });

  it("marks a backgrounded run_command tool_result as error when a later SYSTEM_MESSAGE cancels the task", async () => {
    const records = [
      user(0, "audit rules"),
      planner(1, {
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: "python3 slow.py",
              toolSummary: "Slow audit",
            },
          },
        ],
      }),
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: at,
        content: `Created At: ${at}\nTool is running as a background task with task id: ${ID}/task-2`,
      },
      system(3, "SYSTEM_MESSAGE", {
        content: wrap(
          `[Message] timestamp=${at} sender=${ID}/task-2 priority=MESSAGE_PRIORITY_LOW content=Task id "${ID}/task-2" was canceled with result:\nTool execution was canceled`,
        ),
      }),
    ];
    const whole = await project(records);
    expect(whole.status).toBe("known");
    if (whole.status !== "known") return;
    const resultMsg = whole.messages.find(
      (m) => m.uuid === `${ID}:step-1:tool-0:result`,
    );
    const block = Array.isArray(resultMsg?.message?.content)
      ? (resultMsg.message.content[0] as {
          is_error?: boolean;
          content?: string;
        })
      : undefined;
    expect(block?.is_error).toBe(true);
    expect(block?.content).toContain("Tool execution was canceled");
  });

  it("normalizes persisted run_command envelopes into Bash toolUseResult with unwrapped stdout and exitCode", async () => {
    const acliBody =
      '# acli: 1 +commentary\r\n{"ok":true,"_acli":{"commentary":[{"text":"**Gate OK**"}]}}\r\n';
    const records = [
      user(0, "run gate"),
      planner(1, {
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: "gate push --dry-run" },
          },
        ],
      }),
      {
        ...result(2, "DONE", { exit_code: 0 }),
        content: `Created At: ${at}\nCompleted At: ${at}\nCommand exited with code 0.\n\nCommand output:\n${acliBody}`,
      },
    ];
    const whole = await project(records);
    expect(whole.status).toBe("known");
    if (whole.status !== "known") return;
    const resultMsg = whole.messages.find(
      (m) => m.uuid === `${ID}:step-1:tool-0:result`,
    );
    expect(resultMsg?.toolUseResult).toEqual({
      stdout: acliBody,
      stderr: "",
      interrupted: false,
      isImage: false,
      exitCode: 0,
    });
    const structured = resultMsg?.toolUseResult as
      | { stdout?: string }
      | undefined;
    expect(initialAcliFormat(structured?.stdout ?? "", true)).toBe("json");
    expectEverySplitMatches(records.map(recordOf), whole.messages);
  });
});
