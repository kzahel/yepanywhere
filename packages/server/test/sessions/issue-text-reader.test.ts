import { mkdtemp, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readIssueTextBatch } from "../../src/sessions/issue-text-reader.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true });
});
const line = (id: string) =>
  JSON.stringify({
    type: "user",
    uuid: id,
    timestamp: "2026-09-14T12:00:00Z",
    message: { role: "user", content: `needle ${id}` },
  });
async function fixture(text: string) {
  const directory = await mkdtemp(join(tmpdir(), "search-text-"));
  directories.push(directory);
  const path = join(directory, "session.jsonl");
  await writeFile(path, text);
  return {
    path,
    read: (cursor?: string, questions?: boolean) =>
      readIssueTextBatch("claude", [{ path }], {
        cursor,
        questions,
        signal: new AbortController().signal,
        maxRecords: 4,
      }),
  };
}

it("leaves an unfinished live record at the tail without reporting a read failure", async () => {
  const second = line("second");
  const { path, read } = await fixture(
    `${line("first")}\n${second.slice(0, 30)}`,
  );
  const initial = await read();
  expect(initial.done).toBe(true);
  expect(initial.partial).toBe(true);
  expect(initial.recordErrors).toBe(false);
  expect(initial.diagnostics).toEqual([]);
  await appendFile(path, `${second.slice(30)}\n`);
  const next = await read(initial.cursor);
  expect(next.restarted).toBeUndefined();
  expect(next.messages.map((m) => m.id)).toEqual(["second"]);
  expect(next.partial).toBe(false);
});

it("identifies skipped records by byte offset and a preceding readable turn", async () => {
  const prefix = `${line("first")}\n`;
  const { read } = await fixture(
    `${prefix}not-json\n${"x".repeat(1024 * 1024 + 1)}\n${line("last")}\n`,
  );
  const batch = await read();
  expect(batch.partial).toBe(true);
  expect(batch.diagnostics).toHaveLength(2);
  expect(batch.diagnostics?.[0]).toMatchObject({
    byteOffset: Buffer.byteLength(prefix),
    messageId: "first",
  });
  expect(batch.diagnostics?.[1]?.message).toContain(
    "1048576-byte search limit",
  );
  const next = await read(batch.cursor);
  expect(next.diagnostics).toEqual([]);
});

it("returns a valid replacement cursor and new turns after a native rewrite", async () => {
  const { path, read } = await fixture(`${line("old")}\n`);
  const initial = await read();
  await writeFile(path, `${line("replacement-with-a-longer-id")}\n`);
  const next = await read(initial.cursor);
  expect(next.restarted).toBe(true);
  expect(next.messages.map((m) => m.id)).toEqual([
    "replacement-with-a-longer-id",
  ]);
  expect(next.partial).toBe(false);
});

it("keeps Codex context rows out of search when they are appended later", async () => {
  const record = (type: string, payload: unknown) =>
    `${JSON.stringify({ timestamp: "2026-12-25T00:00:00.000Z", type, payload })}\n`;
  const said = (text: string) =>
    record("response_item", {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    });
  const { path } = await fixture(
    said("Fix the relay") +
      record("event_msg", { type: "user_message", message: "Fix the relay" }),
  );
  const read = (cursor?: string) =>
    readIssueTextBatch("codex", [{ path }], {
      cursor,
      signal: new AbortController().signal,
    });
  const first = await read();
  expect(first.messages.map(({ text }) => text)).toEqual(["Fix the relay"]);
  await appendFile(
    path,
    said("A context note the harness wrote") +
      record("event_msg", { type: "token_count" }),
  );
  expect((await read(first.cursor)).messages).toEqual([]);
});

it("returns a question tool's text apart from the searchable messages", async () => {
  const assistant = (uuid: string, content: unknown[]) =>
    JSON.stringify({
      type: "assistant",
      uuid,
      timestamp: "2026-12-30T12:00:00Z",
      message: { role: "assistant", content },
    });
  const { read } = await fixture(
    `${assistant("ask", [
      { type: "text", text: "One decision." },
      {
        type: "tool_use",
        id: "t1",
        name: "AskUserQuestion",
        input: {
          questions: [
            {
              header: "ABC-1",
              question: "Close ABC-2?",
              options: [
                { label: "Fold into ABC-3", description: "ABC-4 waits" },
                { label: "No", preview: "ABC-5 sample output" },
              ],
            },
          ],
        },
      },
    ])}\n${assistant("bash", [
      {
        type: "tool_use",
        id: "t2",
        name: "Bash",
        input: { command: "echo ABC-9" },
      },
    ])}\n`,
  );
  expect((await read()).questions).toBeUndefined();
  const batch = await read(undefined, true);
  expect(batch.messages.map(({ text }) => text)).toEqual(["One decision."]);
  expect(batch.questions?.map(({ id, text }) => [id, text])).toEqual([
    ["ask", "ABC-1"],
    ["ask", "Close ABC-2?"],
    ["ask", "Fold into ABC-3"],
    ["ask", "ABC-4 waits"],
    ["ask", "No"],
  ]);
});

it("returns Codex question text its saved transcript carries", async () => {
  const record = (type: string, payload: unknown) =>
    `${JSON.stringify({ timestamp: "2026-12-30T00:00:00.000Z", type, payload })}\n`;
  const { path } = await fixture(
    record("response_item", {
      type: "function_call",
      name: "request_user_input",
      call_id: "call-1",
      arguments: JSON.stringify({
        questions: [
          { id: "q", header: "Scope", question: "Do ABC-1?", options: null },
        ],
      }),
    }) +
      record("event_msg", {
        type: "item_completed",
        thread_id: "thread",
        turn_id: "turn",
        item: {
          type: "AgentMessage",
          id: "async-1",
          delivery: "async",
          content: [{ type: "Text", text: "Next is ABC-2?" }],
          questions: [
            { title: "Next is ABC-2?", options: ["Do ABC-3", "ABC"] },
          ],
        },
      }),
  );
  const batch = await readIssueTextBatch("codex", [{ path }], {
    signal: new AbortController().signal,
    questions: true,
  });
  expect(batch.messages.map(({ text }) => text)).toEqual(["Next is ABC-2?"]);
  expect(batch.questions?.map(({ text }) => text)).toEqual([
    "Scope",
    "Do ABC-1?",
    "Do ABC-3",
    // Part of ABC-2 in the prose, but not said there itself.
    "ABC",
  ]);
});
