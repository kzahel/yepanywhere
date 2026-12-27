import {
  appendFile,
  lstat,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrapProjectBossNote } from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ConversationFiles,
  hasConversationFile,
} from "../../src/conversation/conversation-files.js";
import type { ConversationFileState } from "../../src/conversation/conversation-file-state.js";
import { SCOPE_WAIT_MS } from "../../src/core-api/session-scope.js";
import { readConversationRows } from "../../src/sessions/conversation-rows.js";
import type {
  ConversationRowBatch,
  ConversationRowQuery,
} from "../../src/sessions/conversation-row-types.js";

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
  if (!state) throw new Error("No file");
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
        "<command-name>/goal</command-name><command-message>goal</command-message><command-args>ship it</command-args>\n\n[sent 2026-12-25T00:00:00Z]",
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

  await writeFile(
    other.path,
    (await readFile(other.path, "utf8")).replace("Other", "Hello"),
  );
  expect(await body(await refreshed(files))).toContain("Other");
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
        "[sent 2026-12-25T00:00:00Z]\n\nOne\n--------\n\n(12s later)\n\nTwo\n\n[sent 2026-12-25T00:00:12Z]",
      ),
      row("user", "(3 files) look wrong\n\nFix them"),
      row("user", "Explore the code", { isSidechain: true }),
      row("assistant", [{ type: "text", text: "Explored" }], {
        isSidechain: true,
      }),
      row("user", "Status?", { uuid: "sent" }),
      row("user", "<bash-input>git status</bash-input>"),
      row(
        "user",
        "<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>",
      ),
      json({
        type: "attachment",
        uuid: "side",
        isSidechain: true,
        attachment: {
          type: "queued_command",
          commandMode: "prompt",
          prompt: "Side-chain prompt",
        },
      }),
      prose("# AGENTS.md instructions\n\nA draft"),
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

=== User ${time} L8 ===
! git status

=== Agent ${time} L11 ===
# AGENTS.md instructions

A draft
`);
  expect(state.latestUserMessage?.text).toBe("! git status");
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
  expect(await files.refresh("s", 1)).toMatchObject({
    path: files.pathOf("s"),
    updatedAt: null,
    complete: false,
  });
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
  // Asking again keeps a copy that has nothing new in it.
  await utimes(copy, old, old);
  await refreshed(files);
  const note = join(dir, "conversations", "notes.md");
  await writeFile(note, "Someone's own note\n");
  // Left by a server that stopped, beside a file that is not ours.
  await writeFile(`${copy}.part`, await readFile(copy));
  const notes = join(dir, "conversations", "notes.md.part");
  await writeFile(notes, "someone's notes");
  await files.sweep();
  expect(await readFile(notes, "utf8")).toBe("someone's notes");
  await stat(copy);
  await stat(note);
  await expect(stat(`${copy}.part`)).rejects.toThrow("ENOENT");
  await rm(path);
  await files.sweep();
  await expect(stat(copy)).rejects.toThrow("ENOENT");
});

it("leaves the earlier copy whole until the new one is", async () => {
  await writeFile(path, row("user", "First"));
  const earlier = await refreshed(filesOf());
  const before = await readFile(earlier.path, "utf8");
  // A later server makes the copy again, and is slow to.
  const claude = readerOf("claude");
  let open!: () => void;
  const held = new Promise<void>((done) => {
    open = done;
  });
  let reads = 0;
  const files = filesOf(async (query) => {
    if (reads++) await held;
    const batch = await claude(query);
    return reads === 1 ? { ...batch, done: false } : batch;
  });
  await appendFile(path, row("user", "Second"));
  const early = await files.refresh("s", 200);
  expect(early).toMatchObject({ complete: false, path: earlier.path });
  expect(early?.updatedAt).not.toBeNull();
  expect(await readFile(earlier.path, "utf8")).toBe(before);
  open();
  const state = await refreshed(files);
  expect(state.complete).toBe(true);
  expect(await body(state)).toContain("Second");
});

it("never writes through a link put in the copy's place", async () => {
  await writeFile(path, prose("first"));
  const files = filesOf();
  const { path: copy } = await refreshed(files);
  const elsewhere = join(dir, "elsewhere.md");
  const { atime, mtime } = await stat(copy);
  await rename(copy, elsewhere);
  await utimes(elsewhere, atime, mtime);
  await symlink(elsewhere, copy);
  const before = await readFile(elsewhere, "utf8");

  await appendFile(path, prose("second"));
  const state = await refreshed(files);
  expect(await body(state)).toContain("second");
  expect((await lstat(copy)).isSymbolicLink()).toBe(false);
  expect(await readFile(elsewhere, "utf8")).toBe(before);
});

it("names a file for any session id", async () => {
  await writeFile(path, prose("hello"));
  const files = filesOf();
  const state = await files.refresh("*".repeat(256), 10_000);
  expect(await readFile(state!.path, "utf8")).toContain("hello");
  expect(files.pathOf("a*b")).toBe(join(dir, "conversations", "a%2Ab.md"));
});

it("keeps what a user wrote about AGENTS.md, and drops the file itself", async () => {
  await writeFile(
    path,
    row("user", "# AGENTS.md instructions are too long. Shorten them.") +
      row(
        "user",
        "# AGENTS.md instructions for /w\n\n<INSTRUCTIONS>\nBe brief",
      ),
  );
  const text = await body(await refreshed(filesOf()));
  expect(text).toContain("are too long");
  expect(text).not.toContain("Be brief");
});

it("says a copy is behind while its turn has not come", async () => {
  await writeFile(path, row("user", "First"));
  const claude = readerOf("claude");
  let open!: () => void;
  const held = new Promise<void>((done) => {
    open = done;
  });
  const files = new ConversationFiles({
    dataDir: dir,
    reader: async (id) => {
      if (id !== "s") await held;
      return claude;
    },
  });
  await refreshed(files);
  await appendFile(path, row("user", "Second"));
  files.refreshSoon(["a", "b"]);
  expect(await files.refresh("s", 20)).toMatchObject({
    complete: false,
    latestUserMessage: { text: "First" },
  });
  open();
  expect(await refreshed(files)).toMatchObject({
    complete: true,
    latestUserMessage: { text: "Second" },
  });
});

it("brings an old copy up to date when a loaded host needs over four seconds", async () => {
  await writeFile(path, row("user", "First"));
  const claude = readerOf("claude");
  let slow = false;
  let reading!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((done) => {
    reading = done;
  });
  const finished = new Promise<void>((done) => {
    finish = done;
  });
  const files = filesOf(async (query) => {
    if (slow) {
      reading();
      await finished;
    }
    return claude(query);
  });
  await refreshed(files);
  await appendFile(path, row("user", "Second"));
  slow = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const scope = files.refresh("s", SCOPE_WAIT_MS);
    await started;
    await vi.advanceTimersByTimeAsync(6_000);
    finish();
    expect(await scope).toMatchObject({
      complete: true,
      latestUserMessage: { text: "Second" },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("starts over after a failure, with nothing lost", async () => {
  await writeFile(path, row("user", "First"));
  const claude = readerOf("claude");
  let fail = false;
  const files = filesOf(async (query) => {
    const batch = await claude(query);
    if (!fail) return batch;
    fail = false;
    // The rows are taken in, and then the next read fails.
    return {
      ...batch,
      get done(): boolean {
        throw new Error("disk full");
      },
    };
  });
  await refreshed(files);
  await appendFile(path, row("user", "Second"));
  fail = true;
  expect(await files.refresh("s", 10_000)).toBeUndefined();
  const text = await body(await refreshed(files));
  expect(text.match(/=== User/g)).toHaveLength(2);
  expect(text).toContain("Second");
});

it("limits the time of each read, not of a long transcript", async () => {
  await writeFile(path, row("user", "First"));
  const claude = readerOf("claude");
  const signals = new Set<AbortSignal>();
  const files = filesOf(async (query) => {
    signals.add(query.signal);
    const batch = await claude(query);
    return { ...batch, done: signals.size === 3 };
  });
  expect((await refreshed(files)).complete).toBe(true);
  expect(signals.size).toBe(3);
});

it("shows a new Codex session's first message once, however it is read", async () => {
  const codexRow = (type: string, payload: unknown) =>
    json({ timestamp: at, type, payload });
  const said = (text: string) =>
    codexRow("response_item", {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    });
  const files = filesOf(readerOf("codex"));
  await writeFile(path, said("A context note") + said("Fix the relay"));
  await refreshed(files);
  const event = codexRow("event_msg", {
    type: "user_message",
    message: "Fix the relay",
  });
  await appendFile(path, event.slice(0, 30));
  await refreshed(files);
  await appendFile(path, event.slice(30));
  const state = await refreshed(files);
  expect(await body(state)).toBe(`=== User ${time} L2 ===\nFix the relay\n`);
  expect(state.firstUserMessage?.text).toBe("Fix the relay");
});

it("has no file for a harness without a forward reader", async () => {
  const files = new ConversationFiles({
    dataDir: dir,
    reader: async () => undefined,
  });
  expect(await files.refresh("s", 10_000)).toBeUndefined();
  expect(hasConversationFile("claude", "/x/s.jsonl")).toBe(true);
  expect(hasConversationFile("opencode", "/x/s.jsonl")).toBe(false);
  expect(hasConversationFile("codex", "/x/s.jsonl.zst")).toBe(false);
});
