import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrapProjectBossNote } from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type ConversationFileState,
  ConversationFiles,
} from "../../src/conversation/conversation-files.js";
import {
  type ConversationRowBatch,
  type ConversationRowQuery,
  readConversationRows,
} from "../../src/sessions/conversation-rows.js";

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ya-conversation-"));
  path = join(dir, "session.jsonl");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const at = "2026-12-25T00:00:00.000Z";
const time = "2026-12-25T00:00:00Z";
let next = 0;
const json = (value: unknown) => `${JSON.stringify(value)}\n`;
const row = (type: "user" | "assistant", content: unknown, extra = {}) =>
  json({
    type,
    uuid: `m${next++}`,
    timestamp: at,
    sessionId: "s",
    message: { role: type, content },
    ...extra,
  });
const prose = (text: string) => row("assistant", [{ type: "text", text }]);
const tool = (name: string) =>
  row("assistant", [{ type: "tool_use", id: `t${next}`, name, input: {} }]);
const result = () =>
  row("user", [{ type: "tool_result", tool_use_id: "t", content: "output" }]);

type Read = (query: ConversationRowQuery) => Promise<ConversationRowBatch>;
const readerOf =
  (provider: "claude" | "codex" | "pi", paths = [path]): Read =>
  (query) =>
    readConversationRows(
      provider,
      paths.map((path) => ({ path })),
      query,
    );
const filesOf = (
  read: Read | undefined = readerOf("claude"),
  senders?: Map<string, string>,
) =>
  new ConversationFiles({
    dataDir: dir,
    reader: async () => read,
    senders: () => senders ?? new Map(),
  });
async function refreshed(files: ConversationFiles) {
  const state = await files.refresh("s", 10_000);
  if (!state || state === "pending") throw new Error("No file");
  return state;
}
/** The file after its header. */
async function body(state: ConversationFileState) {
  const text = await readFile(state.path, "utf8");
  expect(Buffer.byteLength(text)).toBe(state.bytes);
  return text.slice(text.indexOf("\n\n") + 2);
}
const lines = async (file: string) =>
  (await readFile(file, "utf8")).split("\n");

it("keeps both sides' words and the transcript line of each", async () => {
  await writeFile(
    path,
    [
      row("user", wrapProjectBossNote("You are the boss", "Fix the relay")),
      prose("Looking"),
      tool("Bash"),
      result(),
      row(
        "user",
        "<task-notification>\n<task-id>x</task-id>\n</task-notification>",
      ),
      tool("Read"),
      result(),
      tool("Bash"),
      row(
        "user",
        "This session is being continued from a previous conversation that ran out of context. Goal: relay",
      ),
      row(
        "user",
        "<command-name>/goal</command-name><command-message>goal</command-message><command-args>ship it</command-args>",
      ),
      json({
        type: "attachment",
        uuid: "a1",
        timestamp: at,
        attachment: {
          type: "queued_command",
          commandMode: "prompt",
          prompt: "And keep the tests",
        },
      }),
      prose("Relay fixed"),
    ].join(""),
  );
  const state = await refreshed(filesOf());
  expect(await body(state)).toBe(
    `
=== User ${time} L1 ===
Fix the relay

=== Agent ${time} L2 ===
Looking

--- tools L3-L8: 2 Bash, 1 Read

=== Compacted ${time} L9 ===
This session is being continued from a previous conversation that ran out of context. Goal: relay

=== User ${time} L10 ===
/goal ship it

=== User ${time} L11 ===
And keep the tests

=== Agent ${time} L12 ===
Relay fixed
`.slice(1),
  );
  expect(state).toMatchObject({
    complete: true,
    skippedRecords: false,
    firstUserMessage: { text: "Fix the relay", truncated: false },
    latestUserMessage: { text: "And keep the tests" },
  });
  expect((await lines(path))[11]).toContain("Relay fixed");
  expect((await lines(state.path))[1]).toBe(`transcript: ${path}`);
  if (process.platform !== "win32")
    expect((await stat(state.path)).mode & 0o777).toBe(0o600);
});

it("adds what the transcript gained, with one line for a run of tools", async () => {
  await writeFile(path, row("user", "First") + tool("Bash"));
  const read = vi.fn(readerOf("claude"));
  const files = filesOf(read);
  expect(await body(await refreshed(files))).toMatch(/--- tools L2: 1 Bash\n$/);
  await appendFile(path, tool("Edit") + tool("Bash"));
  expect(await body(await refreshed(files))).toMatch(
    /--- tools L2-L4: 2 Bash, 1 Edit\n$/,
  );
  await appendFile(path, prose("Döne ✓") + row("user", "Second"));
  const grown = await refreshed(files);
  expect(await body(grown)).toBe(`=== User ${time} L1 ===
First

--- tools L2-L4: 2 Bash, 1 Edit

=== Agent ${time} L5 ===
Döne ✓

=== User ${time} L6 ===
Second
`);
  const rows = await Promise.all(
    read.mock.results.map(
      ({ value }) => value as Promise<ConversationRowBatch>,
    ),
  );
  expect(rows.map((batch) => batch.rows.length)).toEqual([2, 2, 2]);
  // A later server has no position in the file and makes it again.
  expect(await body(await refreshed(filesOf()))).toBe(await body(grown));
});

it("starts over when the transcript or the copy was changed", async () => {
  await writeFile(path, row("user", "First") + prose("A long enough reply"));
  const files = filesOf();
  await refreshed(files);
  await writeFile(path, row("user", "Other"));
  const other = await refreshed(files);
  expect(await body(other)).toBe(`=== User ${time} L1 ===\nOther\n`);
  expect(other.firstUserMessage?.text).toBe("Other");

  await appendFile(other.path, "someone's note");
  expect(await body(await refreshed(files))).not.toContain("someone's note");
  await rm(other.path);
  expect(await body(await refreshed(files))).toContain("Other");
});

it("leaves out what Yep Anywhere or a side chain said", async () => {
  await writeFile(
    path,
    [
      row("user", "Start as this project's boss session."),
      row("user", '(42s ago, had seen: "Done (mostly)")\n\nShip it'),
      row(
        "user",
        "[sent 2026-12-25T00:00:00Z]\n\nOne\n--------\n\n(12s later)\n\nTwo",
      ),
      row("user", "(3 files) look wrong\n\nFix them"),
      row("user", "Explore the code", { isSidechain: true }),
      row("assistant", [{ type: "text", text: "Explored" }], {
        isSidechain: true,
      }),
      row("user", "Status?", { uuid: "sent" }),
    ].join(""),
  );
  const state = await refreshed(
    filesOf(readerOf("claude"), new Map([["sent", "boss-1"]])),
  );
  expect(await body(state)).toBe(`=== User ${time} L2 ===
Ship it

=== User ${time} L3 ===
One
--------

Two

=== User ${time} L4 ===
(3 files) look wrong

Fix them

=== Session boss-1 ${time} L7 ===
Status?
`);
  expect(state.latestUserMessage?.text).toContain("Fix them");
});

it("says when a record was skipped or is still being written", async () => {
  const files = filesOf();
  await writeFile(path, `${row("user", "First")}{"type":"user", broken\n`);
  expect(await refreshed(files)).toMatchObject({
    complete: true,
    skippedRecords: true,
  });
  await writeFile(path, prose("One") + row("user", "Second").slice(0, 40));
  expect(await refreshed(files)).toMatchObject({
    complete: false,
    skippedRecords: false,
  });
});

it("reads Codex summaries, and hides context rows appended later", async () => {
  const codexRow = (type: string, payload: unknown) =>
    json({ timestamp: at, type, payload });
  const said = (text: string) =>
    codexRow("response_item", {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    });
  const typed = (text: string) =>
    said(text) + codexRow("event_msg", { type: "user_message", message: text });
  await writeFile(
    path,
    typed("Fix the relay") +
      codexRow("compacted", { message: "Relay half fixed" }),
  );
  const files = filesOf(readerOf("codex"));
  await refreshed(files);
  await appendFile(
    path,
    said("A context note the harness wrote") +
      codexRow("response_item", {
        type: "function_call",
        name: "exec_command",
        arguments: "{}",
        call_id: "c",
      }) +
      codexRow("compacted", { message: "" }),
  );
  const text = await body(await refreshed(files));
  expect(text).not.toContain("context note");
  expect(text).toMatch(/=== Compacted \S+ L3 ===\nRelay half fixed\n/);
  expect(text).toMatch(/--- tools L5: 1 /);
  expect(text).toMatch(/=== Compacted \S+ L6 ===\n\(no readable summary/);
});

it("reads Pi prompts, tools and summaries", async () => {
  await writeFile(
    path,
    [
      {
        type: "message",
        id: "a",
        parentId: null,
        message: { role: "user", content: "Fix the relay" },
      },
      {
        type: "message",
        id: "b",
        parentId: "a",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Looking" },
            { type: "toolCall", id: "t", name: "bash", arguments: {} },
          ],
        },
      },
      {
        type: "compaction",
        id: "c",
        parentId: "b",
        summary: "Relay half fixed",
        firstKeptEntryId: "a",
        tokensBefore: 10,
      },
    ]
      .map((entry) => json({ timestamp: at, ...entry }))
      .join(""),
  );
  expect(await body(await refreshed(filesOf(readerOf("pi"))))).toBe(
    `=== User ${time} L1 ===
Fix the relay

=== Agent ${time} L2 ===
Looking

--- tools L2: 1 bash

=== Compacted ${time} L3 ===
Relay half fixed
`,
  );
});

it("names the file each line is in when a fork continues another", async () => {
  const parent = join(dir, "parent.jsonl");
  await writeFile(parent, row("user", "Old") + tool("Bash"));
  await writeFile(path, tool("Bash") + prose("New"));
  const text = await body(
    await refreshed(filesOf(readerOf("claude", [parent, path]))),
  );
  expect(text).toBe(`>>> lines of ${parent}, which this session continues

=== User ${time} L1 ===
Old

--- tools L2: 1 Bash

>>> lines of ${path}

--- tools L1: 1 Bash

=== Agent ${time} L2 ===
New
`);
});

it("lets a caller go while the writing continues for the next", async () => {
  await writeFile(path, row("user", "First"));
  let open!: () => void;
  const held = new Promise<void>((done) => {
    open = done;
  });
  const claude = readerOf("claude");
  const files = filesOf(async (query) => {
    await held;
    return claude(query);
  });
  const caller = new AbortController();
  const cancelled = files.refresh("s", 10_000, caller.signal);
  caller.abort(new Error("gone"));
  await expect(cancelled).rejects.toThrow("gone");
  expect(await files.refresh("s", 1)).toBe("pending");
  const waiting = refreshed(files);
  open();
  expect(await body(await waiting)).toContain("First");
});

it("removes copies whose transcript is gone or that nobody asks for", async () => {
  await writeFile(path, row("user", "First"));
  const files = filesOf();
  const { path: copy } = await refreshed(files);
  await files.sweep();
  await stat(copy);
  const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
  await utimes(copy, old, old);
  await files.sweep();
  await expect(stat(copy)).rejects.toThrow("ENOENT");

  await refreshed(files);
  await rm(path);
  await files.sweep();
  await expect(stat(copy)).rejects.toThrow("ENOENT");
});

it("has no file for a harness without a forward reader", async () => {
  const files = new ConversationFiles({
    dataDir: dir,
    reader: async () => undefined,
  });
  expect(await files.refresh("s", 10_000)).toBeUndefined();
});
