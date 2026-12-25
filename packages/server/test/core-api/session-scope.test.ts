import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrapProjectBossNote } from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApiConversation } from "../../src/core-api/conversation.js";
import {
  createSessionScopeRead,
  type ReadSessionText,
} from "../../src/core-api/session-scope.js";
import { readIssueTextBatch } from "../../src/sessions/issue-text-reader.js";
import { readPiIssueTextBatch } from "../../src/sessions/pi-issue-text.js";

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ya-scope-"));
  path = join(dir, "session.jsonl");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

let next = 0;
const row = (type: "user" | "assistant", content: unknown, extra = {}) =>
  `${JSON.stringify({
    type,
    uuid: `m${next++}`,
    timestamp: "2026-12-25T00:00:00.000Z",
    sessionId: "s",
    message: { role: type, content },
    ...extra,
  })}\n`;
const prose = (text: string) => row("assistant", [{ type: "text", text }]);

const noConversation = async (): Promise<ApiConversation> => {
  throw new Error("The transcript answers");
};
const claude: ReadSessionText = (options) =>
  readIssueTextBatch("claude", [{ path }], options);
const scopeRead = (reader = claude) =>
  createSessionScopeRead({
    textReader: async () => reader,
    conversation: noConversation,
  });

it("keeps what the user asked, from the first prompt on, without added text", async () => {
  await writeFile(
    path,
    [
      row("user", wrapProjectBossNote("You are the boss", "Fix the relay")),
      row("assistant", [
        { type: "text", text: "Looking" },
        { type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } },
      ]),
      row("user", [
        { type: "tool_result", tool_use_id: "t", content: "tool output" },
      ]),
      row(
        "user",
        "<task-notification>\n<task-id>x</task-id>\n</task-notification>",
      ),
      row(
        "user",
        "This session is being continued from a previous conversation that ran out of context. Goal: relay",
      ),
      row(
        "user",
        "<command-name>/goal</command-name><command-message>goal</command-message><command-args>ship it</command-args>",
      ),
      row("user", "Leave the client alone"),
      `${JSON.stringify({
        type: "attachment",
        uuid: "a1",
        timestamp: "2026-12-25T00:00:01.000Z",
        attachment: {
          type: "queued_command",
          commandMode: "prompt",
          prompt: "And keep the tests",
        },
      })}\n`,
      prose("Relay fixed"),
    ].join(""),
  );
  const scope = await scopeRead()("s", {});
  expect(scope.userMessages.map(({ text }) => text)).toEqual([
    "Fix the relay",
    "/goal ship it",
    "Leave the client alone",
    "And keep the tests",
  ]);
  expect(scope.compactionSummary?.text).toContain("Goal: relay");
  expect(scope.latestAgentMessage?.text).toBe("Relay fixed");
  expect(scope).toMatchObject({ complete: true, omittedUserMessages: 0 });
});

it("shortens messages before leaving out the middle, within maxChars", async () => {
  const messages = Array.from(
    { length: 300 },
    (_, index) => `request ${index} ${"x".repeat(400)} end ${index}`,
  );
  await writeFile(path, messages.map((text) => row("user", text)).join(""));
  const read = scopeRead();
  const size = (scope: Awaited<ReturnType<typeof read>>) =>
    scope.userMessages.reduce((sum, { text }) => sum + text.length, 0);

  const wide = await read("s", { maxChars: "50000" });
  expect(wide.omittedUserMessages).toBe(0);
  expect(wide.userMessages).toHaveLength(300);
  expect(wide.userMessages[150]).toMatchObject({ truncated: true });
  expect(wide.userMessages[150]!.text).toMatch(/^request 150 .* end 150$/);
  expect(size(wide)).toBeLessThanOrEqual(50_000);

  const narrow = await read("s", { maxChars: "5000" });
  expect(size(narrow)).toBeLessThanOrEqual(5_000);
  expect(narrow.omittedUserMessages).toBe(300 - narrow.userMessages.length);
  expect(narrow.userMessages[0]!.text).toMatch(/^request 0 /);
  expect(narrow.userMessages.at(-1)!.text).toMatch(/end 299$/);
});

it("reads only what was appended, and starts over after a rewrite", async () => {
  await writeFile(path, row("user", "First") + prose("One"));
  const read = scopeRead();
  await read("s", {});
  const spent = vi.fn();
  const counted = createSessionScopeRead({
    textReader: async () => async (options) => {
      const batch = await claude(options);
      spent(batch.messages.length);
      return batch;
    },
    conversation: noConversation,
  });
  await counted("s", {});
  await appendFile(path, row("user", "Second") + prose("Two"));
  const appended = await counted("s", {});
  expect(appended.userMessages.map(({ text }) => text)).toEqual([
    "First",
    "Second",
  ]);
  expect(appended.latestAgentMessage?.text).toBe("Two");
  expect(spent.mock.calls).toEqual([[2], [2]]);

  await writeFile(path, row("user", "Other"));
  expect((await counted("s", {})).userMessages.map(({ text }) => text)).toEqual(
    ["Other"],
  );
});

it("says when only the end of the conversation was available", async () => {
  const conversation = {
    messages: [
      {
        id: "u",
        role: "user",
        createdAt: null,
        content: [{ kind: "text", format: "plain", text: "Later request" }],
      },
    ],
    coverage: {
      completeForRequest: true,
      earlierInScope: false,
      earlierOutsideScope: "yes",
    },
  } as unknown as ApiConversation;
  const scope = await createSessionScopeRead({
    textReader: async () => undefined,
    conversation: async () => conversation,
  })("s", {});
  expect(scope.userMessages.map(({ text }) => text)).toEqual(["Later request"]);
  expect(scope.complete).toBe(false);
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
      prose("Shipped"),
      row("user", "Explore the code", { isSidechain: true }),
      row("assistant", [{ type: "text", text: "Explored" }], {
        isSidechain: true,
      }),
    ].join(""),
  );
  const scope = await scopeRead()("s", {});
  expect(scope.userMessages.map(({ text }) => text)).toEqual([
    "Ship it",
    "One\n--------\n\nTwo",
    "(3 files) look wrong\n\nFix them",
  ]);
  expect(scope.latestAgentMessage?.text).toBe("Shipped");
});

it("says when a record was skipped or is still being written", async () => {
  const read = scopeRead();
  await writeFile(path, `${row("user", "First")}{"type":"user", broken\n`);
  expect(await read("s", {})).toMatchObject({
    complete: true,
    skippedRecords: true,
  });
  await writeFile(path, row("user", "First") + prose("One"));
  await appendFile(path, row("user", "Second").slice(0, 40));
  expect(await read("s", {})).toMatchObject({
    complete: false,
    skippedRecords: false,
    latestAgentMessage: { text: "One" },
  });
});

it("reads a Codex summary, and hides context rows appended later", async () => {
  const codexRow = (type: string, payload: unknown) =>
    `${JSON.stringify({ timestamp: "2026-12-25T00:00:00.000Z", type, payload })}\n`;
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
  const read = scopeRead((options) =>
    readIssueTextBatch("codex", [{ path }], options),
  );
  expect(await read("s", {})).toMatchObject({
    compactionSummary: { text: "Relay half fixed" },
  });
  await appendFile(
    path,
    said("A context note the harness wrote") +
      codexRow("compacted", { message: "" }),
  );
  const warm = await read("s", {});
  expect(warm.userMessages.map(({ text }) => text)).toEqual(["Fix the relay"]);
  // The latest compaction saved no readable summary.
  expect(warm.compactionSummary).toBeNull();
});

it("reads a Pi compaction summary", async () => {
  const entries = [
    {
      type: "message",
      id: "a",
      parentId: null,
      message: { role: "user", content: "Fix the relay" },
    },
    {
      type: "compaction",
      id: "b",
      parentId: "a",
      summary: "Relay half fixed",
      firstKeptEntryId: "a",
      tokensBefore: 10,
    },
  ];
  await writeFile(
    path,
    entries
      .map(
        (entry) =>
          `${JSON.stringify({ timestamp: "2026-12-25T00:00:00.000Z", ...entry })}\n`,
      )
      .join(""),
  );
  const read = scopeRead((options) => readPiIssueTextBatch(path, options));
  expect(await read("s", {})).toMatchObject({
    userMessages: [{ text: "Fix the relay" }],
    compactionSummary: { text: "Relay half fixed" },
  });
});

it("lets a cancelled caller go while the read continues for the next", async () => {
  await writeFile(path, row("user", "First"));
  let open!: () => void;
  const held = new Promise<void>((done) => {
    open = done;
  });
  const read = scopeRead(async (options) => {
    await held;
    return claude(options);
  });
  const caller = new AbortController();
  const cancelled = read("s", {}, caller.signal);
  caller.abort(new Error("gone"));
  await expect(cancelled).rejects.toThrow("gone");
  const next = read("s", {});
  open();
  expect((await next).userMessages).toHaveLength(1);
});
