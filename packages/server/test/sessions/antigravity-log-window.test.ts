import * as fs from "node:fs";
import { createReadStream } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  antigravityLogLines,
  projectAntigravityLog,
} from "../../src/sessions/antigravity-log-projection.js";
import {
  firstPromptIn,
  LogSource,
} from "../../src/sessions/antigravity-log-source.js";
import {
  type AntigravityLogWindowOptions,
  antigravityMessageStep,
  readAntigravityLogWindow,
} from "../../src/sessions/antigravity-log-window.js";
import type { Message } from "../../src/supervisor/types.js";
import {
  type AntigravityScaleOptions,
  writeAntigravityScaleConversation,
} from "../utils/antigravity-scale-log.js";

const ID = "c0ffee00-0000-4000-8000-000000000196";
let root: string;
let store: string;
let scope: string;
let logPath: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-agy-window-")));
  store = join(root, "antigravity-cli");
  scope = join(store, "conversations");
  logPath = join(
    store,
    "brain",
    ID,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const write = (
  options: Pick<AntigravityScaleOptions, "steps" | "targetBytes"> &
    Partial<AntigravityScaleOptions>,
) =>
  writeAntigravityScaleConversation({
    store,
    id: ID,
    cwd: root,
    checkpointEvery: 150,
    skipEvery: 170,
    interruptedGroupEvery: 90,
    interiorGapGroupEvery: 70,
    shortLog: false,
    summaries: false,
    ...options,
  });

async function whole(path = logPath): Promise<Message[]> {
  const result = await projectAntigravityLog(
    antigravityLogLines(createReadStream(path)),
    { conversationId: ID, ownerLive: false },
  );
  if (result.status !== "known") throw Error(result.reason);
  return result.messages;
}

const read = (
  request: AntigravityLogWindowOptions["request"],
  options: Partial<AntigravityLogWindowOptions> = {},
) =>
  readAntigravityLogWindow({
    scope,
    conversationId: ID,
    ownerLive: false,
    request,
    ...options,
  });

async function known(
  request: AntigravityLogWindowOptions["request"],
  options: Partial<AntigravityLogWindowOptions> = {},
) {
  const window = await read(request, options);
  if (window.status !== "known")
    throw Error(`${window.status}: ${"reason" in window ? window.reason : ""}`);
  return window;
}

const ids = (messages: readonly Message[]) => messages.map((m) => m.uuid);

describe("Antigravity log windows", () => {
  it("pages backward to the start, giving exactly one forward projection", async () => {
    const scale = await write({ steps: 900, targetBytes: 600_000 });
    expect(scale.interruptedGroups.map((group) => group.shape)).toEqual(
      expect.arrayContaining(["suffix", "interior"]),
    );
    const all = await whole();
    // Every window names the conversation's first prompt, read from the head.
    const firstPrompt = all.find((m) => m.type === "user")?.message?.content;
    expect(firstPrompt).toMatch(/^TURN_1_PROMPT STEP_0 /);
    expect((await known({ kind: "complete" })).firstPrompt).toBe(firstPrompt);
    expect(
      (await known({ kind: "latest", compactions: 1 }, { pageBytes: 4096 }))
        .firstPrompt,
    ).toBe(firstPrompt);
    for (const [pageBytes, compactions] of [
      [16 * 1024, 2],
      [1024 * 1024, 1],
      [700, 2],
    ] as const) {
      const pages: Message[][] = [];
      let window = await known({ kind: "latest", compactions }, { pageBytes });
      pages.unshift(window.messages);
      while (window.omittedPrefix) {
        const first = window.messages[0]!;
        // A page starts at a record that is not a tool result.
        expect(first.uuid).not.toMatch(/:result$/);
        window = await known(
          { kind: "before", messageId: first.uuid!, compactions },
          { pageBytes },
        );
        expect(window.anchor).toBe("found");
        expect(window.messages.length).toBeGreaterThan(0);
        pages.unshift(window.messages);
      }
      // Each page holds every result's call: no page renders a result alone.
      for (const page of pages) {
        const calls = new Set(
          page.flatMap((m) =>
            Array.isArray(m.message?.content)
              ? m.message.content.flatMap((b) =>
                  b.type === "tool_use" ? [b.id] : [],
                )
              : [],
          ),
        );
        for (const m of page)
          if (Array.isArray(m.message?.content))
            for (const block of m.message.content)
              if (block.type === "tool_result")
                expect(calls.has(block.tool_use_id)).toBe(true);
      }
      expect(pages.flat()).toEqual(all);
      if (pageBytes === 700) expect(pages.length).toBeGreaterThan(100);
    }
    // ~250 ms locally. 30 CI unit-test runs (Nov 24-26) passed at 0.8-4.8 s and
    // timed out twice at the 5 s default (45604187494, 45801048254), so the
    // observed maximum is at least 5 s: 3x.
  }, 15_000);

  it("resolves every message ID it emits as a page boundary and as an incremental anchor", async () => {
    // Each anchor rereads part of the log. Keep scale coverage in the paging tests.
    const scale = await write({
      steps: 64,
      targetBytes: 22_000,
      seed: 5,
      checkpointEvery: 36,
      skipEvery: 20,
      interruptedGroupEvery: 25,
      interiorGapGroupEvery: 14,
    });
    expect(scale.checkpoints).toBe(1);
    expect(scale.wakes).toBeGreaterThan(0);
    expect(scale.interruptedGroups.map((group) => group.shape)).toEqual(
      expect.arrayContaining(["suffix", "interior"]),
    );
    const all = await whole();
    expect(ids(all).some((id) => id?.endsWith(":result"))).toBe(true);
    for (const [index, message] of all.entries()) {
      const id = message.uuid!;
      expect(antigravityMessageStep(ID, id)).toBeTypeOf("number");
      const before = await known(
        { kind: "before", messageId: id, compactions: 1 },
        { pageBytes: 2048 },
      );
      expect(before.anchor).toBe("found");
      expect(before.messages).toEqual(
        all.slice(index - before.messages.length, index),
      );
      const after = await known(
        { kind: "after", messageId: id, compactions: 1 },
        { pageBytes: 1024 * 1024 },
      );
      expect(after.anchor).toBe("found");
      const at = ids(after.messages).indexOf(id);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(after.messages.slice(at + 1)).toEqual(all.slice(index + 1));
    }
  });

  it("misses a stale or foreign ID cleanly instead of anchoring elsewhere", async () => {
    await write({ steps: 120, targetBytes: 40_000 });
    const latest = await known({ kind: "latest", compactions: 2 });
    for (const stale of [
      `${ID}:12`,
      "8f1c2b3a-0000-4000-8000-000000000001:call",
      `${ID}:step-1:tool-0:call:extra`,
      `${ID}:step-99999`,
      `00000000-0000-4000-8000-000000000000:step-1`,
    ]) {
      const before = await known({
        kind: "before",
        messageId: stale,
        compactions: 2,
      });
      expect([before.anchor, before.messages, before.omittedPrefix]).toEqual([
        "missed",
        [],
        false,
      ]);
      const after = await known({
        kind: "after",
        messageId: stale,
        compactions: 2,
      });
      expect(after.anchor).toBe("missed");
      expect(after.messages).toEqual(latest.messages);
    }
  });

  it("reads afresh when the file is replaced or truncated during a read", async () => {
    await write({ steps: 200, targetBytes: 80_000 });
    const original = await readFile(logPath);
    const replacement = join(root, "replacement.jsonl");
    const newer = await write({ steps: 120, targetBytes: 50_000, seed: 3 });
    const fresh = await whole();
    await rename(newer.fullPath, replacement);
    await writeFile(logPath, original);

    // Replaced: the first attempt's answer describes a file that is gone.
    let attempts = 0;
    const replaced = await known(
      { kind: "latest", compactions: 9 },
      {
        pageBytes: 1024 * 1024,
        afterRead: async (attempt) => {
          attempts = attempt;
          if (attempt === 1) await rename(replacement, logPath);
        },
      },
    );
    expect(attempts).toBe(2);
    expect(replaced.messages).toEqual(fresh);

    // Truncated, then appended to its old size: the boundary check fails.
    await writeFile(logPath, original);
    const cut = original.lastIndexOf(10, original.length / 2) + 1;
    await writeFile(join(root, "cut.jsonl"), original.subarray(0, cut));
    const truncatedAll = await whole(join(root, "cut.jsonl"));
    const truncated = await known(
      { kind: "latest", compactions: 9 },
      {
        pageBytes: 1024 * 1024,
        afterRead: async (attempt) => {
          if (attempt === 1) await truncate(logPath, cut);
        },
      },
    );
    expect(truncated.messages).toEqual(truncatedAll);

    // Rewritten on every attempt: unknown, never a mix of two files.
    const always = await read(
      { kind: "latest", compactions: 2 },
      {
        afterRead: async () => {
          const copy = join(root, "copy.jsonl");
          await writeFile(copy, original);
          await rename(copy, logPath);
        },
      },
    );
    expect(always.status).toBe("unknown");
  });

  const MiB = 1024 * 1024;
  const at = "2026-11-22T08:00:00Z";
  const head = (step: number, type: string, source: string) => ({
    step_index: step,
    source,
    type,
    status: "DONE",
    created_at: at,
  });
  const prompt = (step: number) => ({
    ...head(step, "USER_INPUT", "USER_EXPLICIT"),
    content: `<USER_REQUEST>\nPROMPT_${step}\n</USER_REQUEST>`,
  });
  const reply = (step: number, content: string, extra = {}) => ({
    ...head(step, "PLANNER_RESPONSE", "MODEL"),
    content,
    ...extra,
  });
  const reminder = (step: number, text: string) => ({
    ...head(step, "SYSTEM_MESSAGE", "SYSTEM"),
    content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n${text}\n</SYSTEM_MESSAGE>`,
  });
  const put = async (records: object[]) => {
    await mkdir(join(logPath, ".."), { recursive: true });
    await writeFile(
      logPath,
      records.map((record) => `${JSON.stringify(record)}\n`).join(""),
    );
  };
  /** Every page from the latest back, each with its bytes read. */
  async function pageAll(pageBytes?: number) {
    const pages: Message[][] = [];
    const reads: number[] = [];
    let window = await known({ kind: "latest", compactions: 2 }, { pageBytes });
    for (;;) {
      pages.unshift(window.messages);
      reads.push(window.bytesRead);
      if (!window.omittedPrefix) break;
      window = await known(
        {
          kind: "before",
          messageId: window.messages[0]!.uuid!,
          compactions: 2,
        },
        { pageBytes },
      );
    }
    return { messages: pages.flat(), pages, reads };
  }
  const textOf = (messages: Message[]) =>
    messages.map((m) =>
      typeof m.message?.content === "string"
        ? m.message.content.slice(0, 40)
        : (m.uuid ?? ""),
    );

  it("pages past unreadable records, each shown in its place, and a call agy canceled", async () => {
    const result = (step: number, status: string, content = `R${step}`) => ({
      ...head(step, "GENERIC", "MODEL"),
      status,
      content,
    });
    const call = (name: string) => ({
      tool_calls: [{ name, args: { Path: "/p" } }],
    });
    await put([
      prompt(0),
      reply(1, "A", {
        tool_calls: [
          { name: "read_file", args: { Path: "/a" } },
          { name: "read_file", args: { Path: "/b" } },
        ],
      }),
      // Unreadable from its head (a status YA does not know).
      result(2, "PAUSED"),
      // A head YA reads over a body it does not: observed from the head,
      // shown from the body, alike in every window.
      { ...result(3, "DONE"), novel: [1] },
      // A planner YA cannot read covers the results after it.
      reply(4, "B", { ...call("read_file"), novel: [1] }),
      result(5, "DONE"),
      { ...prompt(6), novel: [1] },
      reply(7, "C", call("run_command")),
      // A canceled call that had output: shown, as an error.
      result(8, "CANCELED", `Created At: ${at}\nPARTIAL`),
      // Real 1.5.26 tail: a question nobody answered before the stop.
      reply(9, "Q", call("ask_question")),
      result(10, "CANCELED", `Created At: ${at}\nStep was canceled`),
    ]);
    const all = await whole();
    expect(textOf(all)).toEqual([
      "PROMPT_0",
      "A",
      `${ID}:step-1:tool-0:call`,
      `${ID}:step-1:tool-1:call`,
      `${ID}:step-1:tool-0:result`,
      `${ID}:step-1:tool-1:result`,
      `${ID}:step-4`,
      `${ID}:step-6`,
      "C",
      `${ID}:step-7:tool-0:call`,
      `${ID}:step-7:tool-0:result`,
      "Q",
      `${ID}:step-9:tool-0:call`,
    ]);
    const partial = all.find((m) => m.uuid === `${ID}:step-7:tool-0:result`);
    expect(partial?.message?.content).toEqual([
      expect.objectContaining({ content: "PARTIAL", is_error: true }),
    ]);
    expect(all.at(-1)!.orphanedToolUseIds).toEqual([`${ID}:step-9:tool-0`]);
    expect((await known({ kind: "complete" })).messages).toEqual(all);
    const latest = await known({ kind: "latest", compactions: 2 });
    expect(latest.messages).toEqual(all);
    expect(latest.unreadable).toEqual([2, 3, 4, 6]);
    // Pages that start at, end at and straddle the unreadable records.
    for (const pageBytes of [1, 200, 400, 700])
      expect((await pageAll(pageBytes)).messages).toEqual(all);
    // Cursors on the rows that stand for unreadable records.
    for (const messageId of [
      `${ID}:step-1:tool-0:result`,
      `${ID}:step-1:tool-1:result`,
      `${ID}:step-4`,
      `${ID}:step-6`,
    ]) {
      const index = all.findIndex((m) => m.uuid === messageId);
      const before = await known({ kind: "before", messageId, compactions: 2 });
      expect(before.anchor, messageId).toBe("found");
      expect(before.messages, messageId).toEqual(all.slice(0, index));
      const after = await known({ kind: "after", messageId, compactions: 2 });
      expect(after.anchor, messageId).toBe("found");
      expect(after.messages, messageId).toEqual(
        all.slice(all.length - after.messages.length),
      );
      expect(ids(after.messages), messageId).toContain(messageId);
    }
  });

  it("finds the title past an unreadable first record, not past an unplaceable line", () => {
    const lines = (...records: unknown[]) =>
      Buffer.from(records.map((r) => `${JSON.stringify(r)}\n`).join(""));
    expect(
      firstPromptIn(lines({ ...head(0, "BROWSER_STEP", "SYSTEM") }, prompt(1))),
    ).toBe("PROMPT_1");
    expect(
      firstPromptIn(Buffer.from(`{"x":1}\n${JSON.stringify(prompt(1))}\n`)),
    ).toBeUndefined();
  });

  it("shows a 12 MiB record on the page before a short reply", async () => {
    await put([
      prompt(0),
      reply(3, "EARLY"),
      reply(5, "z".repeat(12 * MiB)),
      reply(6, "LATE"),
    ]);
    const latest = await known({ kind: "latest", compactions: 2 });
    expect(textOf(latest.messages)).toEqual(["LATE"]);
    expect(latest.cut).toBe("bytes");
    // The real Load older cursor: the latest page's first message.
    const older = await known({
      kind: "before",
      messageId: latest.messages[0]!.uuid!,
      compactions: 2,
    });
    expect(older.messages.map((m) => m.uuid)).toEqual([`${ID}:step-5:text`]);
    expect(older.messages[0]!.message!.content).toHaveLength(12 * MiB);
    // The search crosses the record once, and showing it reads it once more.
    expect(older.bytesRead).toBeLessThan(28 * MiB);
    const all = await pageAll();
    expect(all.messages).toEqual(await whole());
    expect(textOf(all.messages)).toEqual([
      "PROMPT_0",
      "EARLY",
      "z".repeat(40),
      "LATE",
    ]);
  });

  it("pages from a cursor before a 24 MiB record, and shows that record as a placeholder", async () => {
    await put([
      prompt(0),
      reply(3, "EARLY"),
      reply(5, "z".repeat(24 * MiB)),
      reply(6, "LATE"),
    ]);
    const early = await known({
      kind: "before",
      messageId: `${ID}:step-3:text`,
      compactions: 2,
    });
    expect(textOf(early.messages)).toEqual(["PROMPT_0"]);
    expect(early.omittedPrefix).toBe(false);
    const all = await pageAll();
    expect(textOf(all.messages)).toEqual([
      "PROMPT_0",
      "EARLY",
      expect.stringMatching(/^This step is too large to show here/),
      "LATE",
    ]);
    // The complete read shows the same placeholder.
    expect(all.messages).toEqual((await known({ kind: "complete" })).messages);
  });

  it("reads the latest reply after a record larger than any budget, and pages past it", async () => {
    // Text that looks like a record's start must not confuse the search.
    const body = '{"step_index":27,'.repeat(2 * MiB);
    await put([prompt(0), reply(3, "EARLY"), reply(5, body), reply(6, "LATE")]);
    // A placeholder weighs little, so the page reaches past it.
    const latest = await known({ kind: "latest", compactions: 2 });
    expect(textOf(latest.messages).at(-1)).toBe("LATE");
    const all = await pageAll();
    expect(textOf(all.messages)).toEqual([
      "PROMPT_0",
      "EARLY",
      expect.stringMatching(/^This step is too large to show here/),
      "LATE",
    ]);
    expect(all.messages).toEqual((await known({ kind: "complete" })).messages);
    // A page that crosses the large record holds only a fixed part of it.
    expect(Math.max(...all.reads)).toBeLessThan(3 * body.length);
  });

  it("crosses a 35 MiB run of hidden reminders to the prompt before it", async () => {
    await put([
      prompt(0),
      ...Array.from({ length: 400 }, (_, i) =>
        reminder(i + 1, "X".repeat(90 * 1024)),
      ),
    ]);
    const latest = await known({ kind: "latest", compactions: 2 });
    expect(textOf(latest.messages)).toEqual(["PROMPT_0"]);
    expect(latest.omittedPrefix).toBe(false);
    // Each byte of the run is read about once, not once per extension.
    expect(latest.bytesRead).toBeLessThan(40 * MiB);
  });

  it("keeps a planner's error unless the next record reports it, across page boundaries", async () => {
    await put([
      prompt(0),
      reply(1, "PARTIAL", {
        status: "ERROR",
        error: "context canceled by user",
      }),
      {
        ...head(2, "ERROR_MESSAGE", "SYSTEM"),
        error: "API error (attempt 1): context canceled by user",
      },
      prompt(3),
      reply(4, "", { status: "ERROR", error: "quota refused" }),
      prompt(5),
      // A planner error, a tool group, then a different error: both stay.
      reply(6, "", {
        status: "ERROR",
        error: "Original error",
        tool_calls: [{ name: "read_file", args: {} }],
      }),
      { ...head(7, "GENERIC", "MODEL"), content: "result" },
      { ...head(8, "ERROR_MESSAGE", "SYSTEM"), error: "Different error" },
      prompt(9),
      reply(10, "", { status: "ERROR", error: "late cause" }),
    ]);
    const errors = (messages: Message[]) =>
      messages.filter((m) => m.type === "error").map((m) => [m.uuid, m.error]);
    const all = await whole();
    expect(errors(all)).toEqual([
      [`${ID}:step-2`, "API error (attempt 1): context canceled by user"],
      [`${ID}:step-4:error`, "quota refused"],
      [`${ID}:step-6:error`, "Original error"],
      [`${ID}:step-8`, "Different error"],
      [`${ID}:step-10:error`, "late cause"],
    ]);
    for (const pageBytes of [1, 200, 4096])
      expect((await pageAll(pageBytes)).messages).toEqual(all);
    // The repeating ERROR_MESSAGE lands after the old end of the file.
    const before = await known({ kind: "complete" });
    expect(errors(before.messages).at(-1)).toEqual([
      `${ID}:step-10:error`,
      "late cause",
    ]);
    await appendFile(
      logPath,
      `${JSON.stringify({ ...head(11, "ERROR_MESSAGE", "SYSTEM"), error: "API error: late cause" })}\n`,
    );
    const after = await whole();
    expect(errors(after).slice(-1)).toEqual([
      [`${ID}:step-11`, "API error: late cause"],
    ]);
    for (const pageBytes of [1, 4096])
      expect((await pageAll(pageBytes)).messages).toEqual(after);
  });

  it("retries a file truncated between opening it and taking its fence", async () => {
    await put([prompt(0), reply(1, "x".repeat(4096)), reply(2, "LAST")]);
    const keep = (await readFile(logPath)).indexOf(10) + 1;
    const open = fs.promises.open;
    let truncated = false;
    const spy = vi
      .spyOn(fs.promises, "open")
      .mockImplementation(async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (!truncated && String(args[0]).endsWith("transcript_full.jsonl")) {
          const stat = handle.stat.bind(handle);
          handle.stat = (async () => {
            const info = await stat();
            truncated = true;
            await truncate(logPath, keep);
            return info;
          }) as typeof handle.stat;
        }
        return handle;
      });
    try {
      const window = await known({ kind: "latest", compactions: 2 });
      expect(truncated).toBe(true);
      expect(textOf(window.messages)).toEqual(["PROMPT_0"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("retries a file replaced between opening it and checking its identity", async () => {
    await put([prompt(0), reply(1, "OLD")]);
    const replacement = join(root, "replacement.jsonl");
    await writeFile(
      replacement,
      [prompt(0), reply(1, "NEW")]
        .map((record) => `${JSON.stringify(record)}\n`)
        .join(""),
    );
    const open = fs.promises.open;
    let replaced = false;
    const spy = vi
      .spyOn(fs.promises, "open")
      .mockImplementation(async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (!replaced && String(args[0]).endsWith("transcript_full.jsonl")) {
          const stat = handle.stat.bind(handle);
          handle.stat = (async () => {
            const info = await stat();
            replaced = true;
            await rename(replacement, logPath);
            return info;
          }) as typeof handle.stat;
        }
        return handle;
      });
    try {
      const window = await known({ kind: "latest", compactions: 2 });
      expect(replaced).toBe(true);
      expect(textOf(window.messages)).toEqual(["PROMPT_0", "NEW"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("reads a short latest row after a large tool group without holding the group", async () => {
    const results = 26;
    const child = "c0ffee00-0000-4000-8000-0000000001ff";
    const calls = [
      ...Array.from({ length: results }, () => ({
        name: "read_file",
        args: {},
      })),
      { name: "invoke_subagent", args: { Role: "helper" } },
      // The last call has no result: it was interrupted.
      { name: "read_file", args: {} },
    ];
    await put([
      prompt(0),
      reply(1, "", { tool_calls: calls }),
      ...Array.from({ length: results }, (_, i) => ({
        ...head(2 + i, "GENERIC", "MODEL"),
        content: `RESULT_${i} ${"r".repeat(MiB)}`,
      })),
      {
        ...head(2 + results, "GENERIC", "MODEL"),
        content: `Created the following subagent:\n{\n  "conversationId": "${child}"\n}`,
      },
      prompt(30),
      reply(31, "LATEST"),
    ]);
    const latest = await known({ kind: "latest", compactions: 2 });
    expect(textOf(latest.messages)).toEqual(["PROMPT_30", "LATEST"]);
    expect(latest.bytesRead).toBeLessThan(6 * MiB);
    expect(latest.heldPeak).toBeLessThan(64 * 1024);
    // Load older crosses the group holding about one result at a time.
    const older = await known({
      kind: "before",
      messageId: latest.messages[0]!.uuid!,
      compactions: 2,
    });
    expect(older.heldPeak).toBeLessThan(2 * MiB);
    const contents = older.messages.flatMap((m) =>
      Array.isArray(m.message?.content)
        ? m.message.content.flatMap((b) =>
            b.type === "tool_result" ? [String(b.content)] : [],
          )
        : [],
    );
    expect(
      contents.filter((c) =>
        c.startsWith("This result is part of a tool step"),
      ),
    ).toHaveLength(results);
    // A short result in the group is read normally and keeps its child link.
    expect(contents.at(-1)).toContain(child);
    expect(
      older.messages.find((m) => m.uuid === `${ID}:step-1:tool-27:call`)
        ?.orphanedToolUseIds,
    ).toEqual([`${ID}:step-1:tool-27`]);
    // The page is what the complete read shows between the prompts.
    expect(older.messages).toEqual(
      (await known({ kind: "complete" })).messages.slice(1, -2),
    );
  });

  it("pages across a 34 MiB record from the reply after it, both ways", async () => {
    await put([
      prompt(0),
      reply(3, "EARLY"),
      reply(5, "z".repeat(34 * MiB)),
      reply(6, "LATE"),
    ]);
    const before = await known({
      kind: "before",
      messageId: `${ID}:step-6:text`,
      compactions: 2,
    });
    expect(textOf(before.messages)).toEqual([
      expect.stringMatching(/^This step is too large to show here/),
    ]);
    const after = await known({
      kind: "after",
      messageId: `${ID}:step-3:text`,
      compactions: 2,
    });
    expect(textOf(after.messages).at(-1)).toBe("LATE");
  });

  it("shows a 17 MiB record of escaped newlines in milliseconds", async () => {
    await put([
      prompt(0),
      reply(1, "\n".repeat((17 * MiB) / 2)),
      reply(2, "LATE"),
    ]);
    const started = performance.now();
    const all = await pageAll();
    expect(performance.now() - started).toBeLessThan(1000);
    expect(textOf(all.messages)).toEqual([
      "PROMPT_0",
      expect.stringMatching(/^This step is too large to show here/),
      "LATE",
    ]);
  });

  it("shows a group's large results, one with a long error before its time, as placeholders", async () => {
    // Native key order: a GENERIC:ERROR's error precedes created_at, and a
    // 768-byte error pushes the time out of a record's 512-byte head.
    const error = "e".repeat(768);
    const failed = (step: number, extra: object) => ({
      step_index: step,
      source: "MODEL",
      type: "GENERIC",
      status: "ERROR",
      error,
      created_at: at,
      ...extra,
    });
    await put([
      prompt(0),
      reply(1, "", {
        tool_calls: [
          { name: "read_file", args: {} },
          { name: "read_file", args: {} },
        ],
      }),
      { ...head(2, "GENERIC", "MODEL"), content: "a".repeat(10 * MiB) },
      failed(3, { content: "b".repeat(7 * MiB) }),
      // Over the record limit, with the same long error.
      {
        ...failed(4, {}),
        type: "PLANNER_RESPONSE",
        content: "c".repeat(17 * MiB),
      },
      reply(5, "LATE"),
    ]);
    const complete = await known({ kind: "complete" });
    const results = complete.messages.flatMap((m) =>
      Array.isArray(m.message?.content)
        ? m.message.content.flatMap((b) =>
            b.type === "tool_result" ? [b] : [],
          )
        : [],
    );
    expect(
      results.map((b) => [String(b.content).slice(0, 34), b.is_error]),
    ).toEqual([
      ["This result is part of a tool step", false],
      ["This result is part of a tool step", true],
    ]);
    const large = complete.messages.find((m) => m.uuid === `${ID}:step-4:text`);
    expect(large?.message?.content).toMatch(/^This step is too large/);
    // Its time is past the head: left out, not invented.
    expect(large).not.toHaveProperty("timestamp");
    expect((await pageAll()).messages).toEqual(complete.messages);
  });

  it("reads command exit-code heads without decoding their bodies and keeps the oversized result's time", async () => {
    const planner = reply(0, "", {
      tool_calls: [
        { name: "run_command", args: {} },
        { name: "run_command", args: {} },
      ],
    });
    const result = (
      step_index: number,
      exit_code: number,
      content: string,
    ) => ({
      step_index,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      exit_code,
      created_at: at,
      content,
    });
    await put([
      planner,
      result(1, 1, "Command exited with code 1."),
      result(2, 0, "x".repeat(16 * MiB)),
    ]);

    const record = vi.spyOn(LogSource.prototype, "record");
    const window = await known({ kind: "complete" });
    const resultStart = Buffer.byteLength(`${JSON.stringify(planner)}\n`);
    expect(
      record.mock.calls.filter(([line]) => line.start === resultStart),
    ).toHaveLength(1);
    expect(window.unreadable).toBeUndefined();
    expect(window.messages.slice(2)).toMatchObject([
      {
        uuid: `${ID}:step-0:tool-0:result`,
        timestamp: at,
        message: {
          content: [
            {
              type: "tool_result",
              content: "Command exited with code 1.",
              is_error: false,
            },
          ],
        },
      },
      {
        uuid: `${ID}:step-0:tool-1:result`,
        timestamp: at,
        message: {
          content: [
            {
              type: "tool_result",
              content: expect.stringMatching(
                /^This result is part of a tool step too large/,
              ),
              is_error: false,
            },
          ],
        },
      },
    ]);
  });

  it("anchors a catch-up from a result when its group and the rest fit one page", async () => {
    const records = [
      prompt(0),
      reply(1, "PLAN", {
        tool_calls: [
          { name: "read_file", args: {} },
          { name: "read_file", args: {} },
        ],
      }),
      { ...head(2, "GENERIC", "MODEL"), content: "r".repeat(700) },
      { ...head(3, "GENERIC", "MODEL"), content: "s".repeat(700) },
      reply(4, "LATE"),
    ];
    await put(records);
    const bytes = records.map((r) => JSON.stringify(r).length);
    // The planner onward, counted once, fits; counting the walk back to the
    // planner again would not.
    const pageBytes = 2700;
    const page = bytes.slice(1).reduce((a, b) => a + b);
    expect(page).toBeLessThanOrEqual(pageBytes);
    expect(page + bytes[1]! + bytes[2]!).toBeGreaterThan(pageBytes);
    const resultId = `${ID}:step-1:tool-1:result`;
    const window = await known(
      { kind: "after", messageId: resultId, compactions: 2 },
      { pageBytes },
    );
    expect(window.anchor).toBe("found");
    expect(ids(window.messages)).toContain(resultId);
  });

  it("shows an adjacent repeated tool result once and rejects conflicting copies", async () => {
    const start = [
      prompt(0),
      reply(1, "", { tool_calls: [{ name: "run_command", args: {} }] }),
    ];
    const result = {
      ...head(2, "GENERIC", "MODEL"),
      status: "RUNNING",
      content: "task A",
    };
    const end = reply(3, "LATE");
    await put([...start, result, end]);
    const expected = await whole();
    await put([...start, result, result, end]);
    expect((await known({ kind: "complete" })).messages).toEqual(expected);
    expect((await known({ kind: "latest", compactions: 2 })).messages).toEqual(
      expected,
    );
    const messageId = `${ID}:step-1:tool-0:result`;
    const index = expected.findIndex((message) => message.uuid === messageId);
    expect(index).toBeGreaterThan(0);
    expect(
      (await known({ kind: "before", messageId, compactions: 2 })).messages,
    ).toEqual(expected.slice(0, index));
    await put([...start, result, { ...result, content: "task B" }, end]);
    expect(await read({ kind: "latest", compactions: 2 })).toMatchObject({
      status: "unknown",
      reason: "step_index 2 follows 2",
    });
  });

  it("shows an oversized record whose status is not followed by a comma or brace as unreadable in its place", async () => {
    await mkdir(join(logPath, ".."), { recursive: true });
    const oversized = (separator: string) =>
      `{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE"${separator}"created_at":"${at}","content":"${"z".repeat(17 * MiB)}"}\n`;
    for (const [separator, unreadable] of [
      [",", undefined],
      ["x", [5]],
      ["", [5]],
    ] as const) {
      await writeFile(
        logPath,
        `${JSON.stringify(prompt(0))}\n${oversized(separator)}${JSON.stringify(reply(6, "LATE"))}\n`,
      );
      const window = await known({ kind: "complete" });
      expect(window.unreadable, JSON.stringify(separator)).toEqual(unreadable);
      expect(textOf(window.messages).at(-1)).toBe("LATE");
    }
  });

  it("reads a page through a resume boundary without scanning an unterminated suffix after it", async () => {
    await put([prompt(0), reply(1, "BEFORE_RESUME")]);
    const { last: boundary } = await known({ kind: "latest", compactions: 2 });
    const unbounded = await known({ kind: "latest", compactions: 2 });
    // A record still being written after the resume point: no newline yet.
    await appendFile(
      logPath,
      `${JSON.stringify(prompt(2)).slice(0, -1)},"content_tail":"${"u".repeat(96 * MiB)}`,
    );
    const bounded = await known(
      { kind: "latest", compactions: 2 },
      { boundary },
    );
    expect(textOf(bounded.messages)).toEqual(["PROMPT_0", "BEFORE_RESUME"]);
    // About what the same page cost before the suffix, not the suffix.
    expect(bounded.bytesRead).toBeLessThan(unbounded.bytesRead + 8 * 1024);
  });

  it("checks a resume point ending in a large record without reading that record", async () => {
    await put([prompt(0), reply(1, "x".repeat(3 * MiB))]);
    const { last: boundary } = await known({ kind: "latest", compactions: 2 });
    // A live-only catch-up: the resume point and the title, no records.
    const head = await known({ kind: "head" }, { boundary });
    expect(head.firstPrompt).toBe("PROMPT_0");
    // At most the title's fixed 256 KiB read of the file's start and the
    // source checks: nothing that grows with the 3 MiB record.
    expect(head.bytesRead).toBeLessThan(256 * 1024 + 32 * 1024);
    expect(boundary).toMatchObject({ step: 1, start: expect.any(Number) });
    // A record start that is not a line start, or a step that differs, is
    // not that resume point.
    for (const wrong of [
      { ...boundary!, start: boundary!.start! + 1 },
      { ...boundary!, step: 2 },
    ])
      expect((await read({ kind: "head" }, { boundary: wrong })).status).toBe(
        "unknown",
      );
  });

  it("ignores edits after a resume point", async () => {
    await put([prompt(0), reply(1, "BEFORE_RESUME")]);
    const { last: boundary } = await known({ kind: "latest", compactions: 2 });
    await appendFile(logPath, `${JSON.stringify(reply(2, "AFTER"))}\n`);
    const size = fs.statSync(logPath).size;
    // A byte past the resume point changes during every attempt.
    const window = await read(
      { kind: "latest", compactions: 2 },
      {
        boundary,
        afterRead: async (attempt) => {
          const handle = await fs.promises.open(logPath, "r+");
          await handle.write(String(attempt % 10), size - 4);
          await handle.close();
        },
      },
    );
    expect(window.status).toBe("known");
  });

  it("checks a boundary record in a noncanonical encoding against the bytes taken with it", async () => {
    // Parseable, but not the canonical `{"step_index":N,` prefix: keys
    // reordered and a space before the first one.
    const { step_index, ...rest } = reply(1, "BEFORE_RESUME");
    await put([prompt(0)]);
    await appendFile(
      logPath,
      `${JSON.stringify({ ...rest, step_index }).replace("{", "{ ")}\n`,
    );
    const { last: boundary } = await known({ kind: "latest", compactions: 2 });
    expect(boundary).toMatchObject({ step: 1, witness: expect.any(String) });
    await appendFile(logPath, `${JSON.stringify(prompt(2))}\n`);
    const bounded = await known(
      { kind: "latest", compactions: 2 },
      { boundary },
    );
    expect(bounded.messages.map((m) => m.uuid)).toEqual([
      `${ID}:step-0`,
      `${ID}:step-1:text`,
    ]);
    // Other bytes at the same offsets are not that record.
    const changed = await read(
      { kind: "latest", compactions: 2 },
      {
        boundary: {
          ...boundary!,
          witness: `${boundary!.witness!.slice(0, -1)}#`,
        },
      },
    );
    expect(changed.status).toBe("unknown");
  });

  it("reads an empty boundary as an empty log, file or no file", async () => {
    // A new session's owner before its log exists.
    const empty = { step: -1, end: 0 };
    for (const request of [
      { kind: "latest", compactions: 2 },
      { kind: "head" },
    ] as const)
      expect(
        await known(request, { boundary: empty }),
        request.kind,
      ).toMatchObject({ messages: [], omittedPrefix: false });
    await put([prompt(0), reply(1, "ONE")]);
    expect(
      (await known({ kind: "latest", compactions: 2 }, { boundary: empty }))
        .messages,
    ).toEqual([]);
  });

  it("reads a log replaced since its resume point as unknown, even with the same bytes", async () => {
    await put([prompt(0), reply(1, "BEFORE_RESUME")]);
    const { last: boundary } = await known({ kind: "latest", compactions: 2 });
    expect(boundary).toMatchObject({ step: 1 });
    const copy = join(root, "copy.jsonl");
    await writeFile(copy, await readFile(logPath));
    await rename(copy, logPath);
    const read = await readAntigravityLogWindow({
      scope,
      conversationId: ID,
      ownerLive: false,
      request: { kind: "latest", compactions: 2 },
      boundary,
    });
    expect(read.status).toBe("unknown");
  });

  it("reads the log only through a resume boundary, and checks the record there", async () => {
    await put([prompt(0), reply(1, "BEFORE_RESUME")]);
    const resumed = await known({ kind: "latest", compactions: 2 });
    const boundary = resumed.last!;
    expect(boundary).toMatchObject({
      step: 1,
      end: (await readFile(logPath)).length,
      ino: fs.statSync(logPath).ino,
    });
    // The resumed owner's turn is logged after the boundary.
    await appendFile(
      logPath,
      `${JSON.stringify(prompt(2))}\n${JSON.stringify(reply(3, "AFTER_RESUME"))}\n`,
    );
    const options = { boundary };
    expect(
      textOf(
        (await known({ kind: "latest", compactions: 2 }, options)).messages,
      ),
    ).toEqual(["PROMPT_0", "BEFORE_RESUME"]);
    expect(
      textOf((await known({ kind: "complete" }, options)).messages),
    ).toEqual(["PROMPT_0", "BEFORE_RESUME"]);
    const after = await known(
      { kind: "after", messageId: `${ID}:step-0`, compactions: 2 },
      options,
    );
    expect(after.anchor).toBe("found");
    expect(textOf(after.messages)).toEqual(["PROMPT_0", "BEFORE_RESUME"]);
    const before = await known(
      { kind: "before", messageId: `${ID}:step-1:text`, compactions: 2 },
      options,
    );
    expect(textOf(before.messages)).toEqual(["PROMPT_0"]);
    // A step after the boundary is not in this log's view.
    expect(
      (
        await known(
          { kind: "before", messageId: `${ID}:step-3:text`, compactions: 2 },
          options,
        )
      ).anchor,
    ).toBe("missed");
    // A boundary the file no longer matches makes the log unknown.
    for (const wrong of [
      { step: 2, end: boundary.end },
      { step: 1, end: boundary.end - 1 },
      { step: 1, end: boundary.end + 10_000 },
    ])
      expect(
        (await read({ kind: "latest", compactions: 2 }, { boundary: wrong }))
          .status,
      ).toBe("unknown");
  });

  it("reports a missing log, and one with no complete record, as missing", async () => {
    expect((await read({ kind: "latest", compactions: 2 })).status).toBe(
      "missing",
    );
    await mkdir(join(logPath, ".."), { recursive: true });
    await writeFile(logPath, '{"step_index":0,');
    expect((await read({ kind: "latest", compactions: 2 })).status).toBe(
      "missing",
    );
  });

  it("reads a bounded number of bytes for a page of the 500 MB scale target", async () => {
    const scale = await write({
      steps: 100_000,
      targetBytes: 500_000_000,
      checkpointEvery: 2000,
      skipEvery: 25_000,
      interruptedGroupEvery: 30_000,
      interiorGapGroupEvery: 40_000,
    });
    expect(scale.fullBytes).toBeGreaterThan(450_000_000);
    const latest = await known({ kind: "latest", compactions: 2 });
    expect(latest.omittedPrefix).toBe(true);
    expect(latest.messages.length).toBeGreaterThan(100);
    // The 4 MiB page, at most one more read chunk and the source checks.
    expect(latest.bytesRead).toBeLessThan(6 * 1024 * 1024);
    const older = await known({
      kind: "before",
      messageId: latest.messages[0]!.uuid!,
      compactions: 2,
    });
    expect(older.messages.length).toBeGreaterThan(100);
    // The search for the cursor adds a few probes of one record each.
    expect(older.bytesRead).toBeLessThan(8 * 1024 * 1024);
    // An ID its record does not have misses after one page's reads.
    const step = antigravityMessageStep(ID, latest.messages[0]!.uuid!);
    const absent = await known({
      kind: "before",
      messageId: `${ID}:step-${step}:tool-99:call`,
      compactions: 2,
    });
    expect([absent.anchor, absent.messages]).toEqual(["missed", []]);
    expect(absent.bytesRead).toBeLessThan(8 * 1024 * 1024);
    const caughtUp = await known({
      kind: "after",
      messageId: latest.messages.at(-1)!.uuid!,
      compactions: 2,
    });
    expect(caughtUp.anchor).toBe("found");
    expect(caughtUp.bytesRead).toBeLessThan(2 * 1024 * 1024);
  }, 60_000);
});

describe("Antigravity log lines", () => {
  /**
   * A source over `text` whose reads fail past a bound: a spin awaits only
   * microtasks, which no test timeout interrupts.
   */
  async function source(text: string) {
    const path = join(root, "lines.jsonl");
    await writeFile(path, text);
    const handle = await fs.promises.open(path);
    const lines = new LogSource(handle, text.length);
    let reads = 0;
    const original = lines.read.bind(lines);
    vi.spyOn(lines, "read").mockImplementation((start, length) => {
      if (++reads > 1000) throw Error("the search makes no progress");
      return original(start, length);
    });
    return { lines, close: () => handle.close() };
  }
  const span = (line: { start: number; end: number } | undefined) =>
    line && [line.start, line.end];

  it("finds a leading blank line", { timeout: 5000 }, async () => {
    const { lines, close } = await source('\n{"step_index":0}\n');
    expect(span(await lines.lineBefore(1))).toEqual([0, 0]);
    expect(await lines.lineBefore(0)).toBeUndefined();
    await close();
  });

  it("finds every line of a newline-only file", { timeout: 5000 }, async () => {
    const { lines, close } = await source("\n\n\n");
    const found = [];
    for (let end = 3; end > 0; ) {
      const line = await lines.lineBefore(end);
      found.push(span(line));
      end = line!.start;
    }
    expect(found).toEqual([
      [2, 2],
      [1, 1],
      [0, 0],
    ]);
    await close();
  });

  it("finds consecutive blank lines mid-file both ways", {
    timeout: 5000,
  }, async () => {
    const text = '{"a":1}\n\n\n{"b":2}\n';
    const { lines, close } = await source(text);
    expect(span(await lines.lineBefore(10))).toEqual([9, 9]);
    expect(span(await lines.lineBefore(9))).toEqual([8, 8]);
    expect(span(await lines.lineBefore(8))).toEqual([0, 7]);
    const { lines: forward, close: closeForward } = await source(text);
    expect(span(await forward.lineFrom(8, text.length))).toEqual([8, 8]);
    expect(span(await forward.lineFrom(9, text.length))).toEqual([9, 9]);
    await close();
    await closeForward();
  });

  it("reads a log with blank lines as unknown, never spinning", {
    timeout: 5000,
  }, async () => {
    // A spin awaits only microtasks, which no test timeout interrupts.
    const original = LogSource.prototype.read;
    let reads = 0;
    vi.spyOn(LogSource.prototype, "read").mockImplementation(function (
      this: LogSource,
      start,
      length,
    ) {
      if (++reads > 10_000) throw Error("the search makes no progress");
      return original.call(this, start, length);
    });
    await mkdir(join(logPath, ".."), { recursive: true });
    const record = `${JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-22T08:00:00Z",
      content: "<USER_REQUEST>\nHI\n</USER_REQUEST>",
    })}\n`;
    for (const text of [`\n${record}`, "\n\n\n", `${record}\n\n${record}`]) {
      await writeFile(logPath, text);
      for (const request of [
        { kind: "latest", compactions: 2 },
        { kind: "complete" },
      ] as const)
        expect(await read(request)).toMatchObject({
          status: "unknown",
          reason: "the log has an empty line",
        });
    }
  });
});
