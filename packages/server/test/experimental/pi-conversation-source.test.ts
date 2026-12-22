import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  type ApiConversation,
  createConversationFollow,
  createConversationRead,
} from "../../src/core-api/conversation.js";
import { ConversationSubscriptions } from "../../src/experimental/conversation-subscriptions.js";
import { createProviderConversationSource } from "../../src/experimental/provider-conversation-source.js";
import { PiSessionCatalogAdapter } from "../../src/sessions/catalog-adapters/pi-catalog-adapter.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import { PiSessionReader } from "../../src/sessions/pi-reader.js";

const sessionId = "019pi-v0-conversation";
const at = (second: number) =>
  new Date(Date.UTC(2026, 11, 22, 10, 0, second)).toISOString();

let dir: string;
let path: string;
let row: SessionCatalogRow;
let reader: PiSessionReader;
let subscriptions: ConversationSubscriptions;
let proc: ReturnType<typeof owner> | undefined;
let changed: () => void;
let read: ReturnType<typeof createConversationRead>;
let follow: ReturnType<typeof createConversationFollow>;

/** Pi's v3 JSONL records; each hangs off the one before unless told otherwise. */
let leaf: string | null;
const node = (type: string, id: string, second: number, fields: object) => {
  const line = `${JSON.stringify({ type, id, parentId: leaf, timestamp: at(second), ...fields })}\n`;
  leaf = id;
  return line;
};
const user = (id: string, second: number, content: unknown) =>
  node("message", id, second, { message: { role: "user", content } });
const assistant = (
  id: string,
  second: number,
  content: unknown[],
  fields: object = {},
) =>
  node("message", id, second, {
    message: { role: "assistant", yaMessageId: `ya-${id}`, content, ...fields },
  });
const text = (value: string) => ({ type: "text", text: value });
const bash = (id: string, command: string) => ({
  type: "toolCall",
  id,
  name: "bash",
  arguments: { command },
});
const result = (call: string, second: number, value: string, isError = false) =>
  node("message", `node-${call}`, second, {
    message: {
      role: "toolResult",
      toolCallId: call,
      toolName: "bash",
      content: [text(value)],
      isError,
    },
  });

type Live = {
  type: string;
  uuid: string;
  timestamp: string;
  message: { role: string; content: unknown };
};
const echo = (uuid: string, second: number, content: unknown): Live => ({
  type: "user",
  uuid,
  timestamp: at(second),
  message: { role: "user", content },
});
const image = (data: string) => ({
  type: "image",
  source: { type: "base64", media_type: "image/png", data },
});
const reply = (uuid: string, second: number, value: string): Live => ({
  type: "assistant",
  uuid,
  timestamp: at(second),
  message: { role: "assistant", content: [text(value)] },
});

function owner(state: string, history: Live[] = []) {
  const listeners = new Set<(event: unknown) => void>();
  const process = {
    sessionId,
    provider: "pi",
    state: { type: state },
    registerViewer: () => () => {},
    subscribe: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getMessageHistory: () => history,
  };
  return {
    process,
    say(message: Live) {
      history.push(message);
      for (const listener of listeners) listener({ type: "message", message });
    },
    become(type: string) {
      process.state = { type };
      for (const listener of listeners)
        listener({ type: "state-change", state: process.state });
    },
  };
}

beforeEach(async () => {
  leaf = null;
  proc = undefined;
  changed = () => {};
  dir = await realpath(await mkdtemp(join(tmpdir(), "ya-pi-conversation-")));
  const projectPath = join(dir, "project");
  const sessionsDir = join(dir, "sessions");
  await mkdir(join(sessionsDir, "--project--"), { recursive: true });
  path = join(
    sessionsDir,
    "--project--",
    `2026-12-22T10-00-00-000Z_${sessionId}.jsonl`,
  );
  await writeFile(
    path,
    `${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: projectPath, timestamp: at(0) })}\n`,
  );
  const scan = await new PiSessionCatalogAdapter({ sessionsDir }).scan({
    catalogEpoch: "test",
    targetGeneration: 1,
    mode: { kind: "complete" },
    signal: new AbortController().signal,
  });
  for await (const found of scan.rows) row = found;
  expect(row.projectId).toBe(toUrlProjectId(projectPath));
  reader = new PiSessionReader({ sessionsDir, projectPath });
  subscriptions = new ConversationSubscriptions(
    createProviderConversationSource({
      readerFactory: () => reader,
      resolve: async () => row,
      getProcess: () => proc?.process as never,
      watch: (_row, invalidate) => {
        changed = invalidate;
        return () => {};
      },
    }),
  );
  read = createConversationRead(subscriptions);
  follow = createConversationFollow(subscriptions, "server");
});
afterEach(async () => {
  subscriptions.close();
  reader.close();
  await rm(dir, { recursive: true, force: true });
});

/** Visible rows as `role: text`, tool counts as `[n tools, m failed]`. */
const shown = (view: ApiConversation) =>
  view.messages.map(
    (message) =>
      `${message.role}: ${message.content
        .map((content) =>
          content.kind === "text"
            ? content.text
            : content.kind === "activity"
              ? `[${content.toolCount} tools, ${content.failedToolCount} failed]`
              : content.kind === "failure"
                ? `<${content.toolName}: ${content.message}>`
                : content.kind,
        )
        .join(" | ")}`,
  );

/** Without the empty reply a working turn shows until its first output. */
const said = (view: ApiConversation) =>
  shown(view).filter((line) => line !== "agent: [0 tools, 0 failed]");

/** Holds the shared source open once it has published its first read. */
const observe = () =>
  new Promise<() => void>((resolve) => {
    const release = subscriptions.subscribe(
      { sessionId, maxMessages: 20, anchorMessageId: null },
      "observer",
      { send: () => resolve(() => release()), close() {} },
    );
  });

async function writeBranchedSession() {
  const lines = [
    user("u1", 1, "First"),
    assistant("a1", 2, [text("Early answer")]),
    node("compaction", "c1", 3, {
      summary: "SUMMARY",
      firstKeptEntryId: "u1",
      tokensBefore: 1000,
    }),
    user("u2", 4, [
      text("Look at this"),
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ]),
    assistant("a2", 5, [
      { type: "thinking", thinking: "PRIVATE" },
      text("Checking."),
      bash("call-1", "true"),
      bash("call-2", "false"),
    ]),
    result("call-1", 6, "fine"),
    result("call-2", 7, "exit status 1", true),
    assistant("a3", 8, [text("It is broken.")]),
    // A refused turn Pi set aside: still in the file, off the active branch.
    user("refused", 9, "Fix it"),
    assistant("refusal", 10, [], {
      stopReason: "error",
      errorMessage: "ABANDONED",
    }),
  ];
  leaf = "a3";
  lines.push(
    node("custom", "retry", 11, {
      customType: "yep-anywhere.effort-retry",
      data: { refusedLevel: "high", retryLevel: "medium", error: "no high" },
    }),
    user("u3", 12, "Fix it"),
    assistant("a4", 13, [{ type: "thinking", thinking: "PRIVATE" }], {
      stopReason: "length",
    }),
  );
  await appendFile(path, lines.join(""));
}

it("projects a cold Pi session's active branch with its tools, notices and windows", async () => {
  await writeBranchedSession();
  const full = await read(sessionId, {});
  expect(full.activity).toBe("unknown");
  const [first, early, look, broken, fix, clipped] = shown(full);
  expect(full.messages).toHaveLength(6);
  expect([first, early, look]).toEqual([
    "user: First",
    "agent: Early answer",
    "user: Look at this | media",
  ]);
  expect(broken).toBe(
    "agent: Checking. | [2 tools, 1 failed] | <Bash: exit status 1> | It is broken.",
  );
  expect(fix).toBe("user: Fix it");
  expect(clipped).toContain("no high");
  expect(clipped).toContain("Response truncated at the output token limit.");
  expect(JSON.stringify(full)).not.toMatch(/PRIVATE|ABANDONED|SUMMARY/);
  expect(full.messages.map((message) => message.id)).toEqual([
    "u1",
    "agent:u1",
    "u2",
    "agent:u2",
    "u3",
    "agent:u3",
  ]);
  expect(full.coverage).toMatchObject({
    completeForRequest: true,
    earlierOutsideScope: "no",
    limitedBy: [],
  });

  const recent = await read(sessionId, { tailCompactions: "1" });
  expect(recent.messages[0]?.id).toBe("u2");
  expect(recent.coverage).toMatchObject({
    earlierOutsideScope: "yes",
    limitedBy: ["compactionScope"],
  });
  const anchored = await read(sessionId, {
    maxMessages: "1",
    anchorMessageId: "agent:u2",
  });
  expect(shown(anchored)).toEqual([broken]);
  expect(anchored.coverage).toMatchObject({
    earlierInScope: true,
    limitedBy: ["maxMessages"],
  });
  await expect(
    read(sessionId, { anchorMessageId: "refused" }),
  ).rejects.toMatchObject({ code: "anchor_unavailable" });
});

it("keeps the newest Pi prose when its history exceeds the projection bytes", async () => {
  const lines = [user("u1", 1, "Old")];
  for (let i = 0; i < 100; i++)
    lines.push(assistant(`big-${i}`, 2, [text("x".repeat(96 * 1024))]));
  lines.push(user("u2", 3, "Latest?"), assistant("a2", 4, [text("Orchid.")]));
  await appendFile(path, lines.join(""));
  const view = await read(sessionId, { maxMessages: "2" });
  expect(shown(view)).toEqual(["user: Latest?", "agent: Orchid."]);
  expect(view.coverage).toMatchObject({
    completeForRequest: false,
    earlierInScope: true,
    limitedBy: expect.arrayContaining(["bytes"]),
  });
});

it("shows each Pi prompt once, mid-turn and settled, whichever ID it has", async () => {
  await appendFile(
    path,
    [user("u1", 1, "continue"), assistant("a1", 2, [text("Step one")])].join(
      "",
    ),
  );
  // The same words again: only its own saved copy may stand in for it.
  proc = owner("in-turn", [
    echo("queue-1", 0, "continue"),
    reply("ya-a1", 2, "Step one"),
    echo("queue-2", 10, "continue"),
  ]);
  const early = await read(sessionId, {});
  expect(early.activity).toBe("working");
  expect(early.messages.map((message) => message.id)).toEqual([
    "u1",
    "agent:u1",
    "queue-2",
    "agent:queue-2",
  ]);

  // Pi saves the prompt; a steer waits in its queue; a template was expanded.
  await appendFile(
    path,
    user("u2", 11, "continue") + assistant("a2", 12, [text("Step two")]),
  );
  proc.say(reply("ya-a2", 12, "Step two"));
  proc.say(echo("queue-3", 13, "/review now"));
  await appendFile(path, user("u3", 14, "Expanded review instructions"));
  proc.say(echo("queue-4", 15, "also check tests"));
  const middle = await read(sessionId, {});
  expect(shown(middle).filter((line) => line.startsWith("user"))).toEqual([
    "user: continue",
    "user: continue",
    "user: Expanded review instructions",
    "user: also check tests",
  ]);

  // Interrupted, the steer goes out joined to the next prompt.
  proc.say(echo("queue-5", 16, "carry on"));
  await appendFile(
    path,
    user("u4", 17, "also check tests\n\ncarry on") +
      assistant("a4", 18, [text("Done")]),
  );
  proc.say(reply("ya-a4", 18, "Done"));
  const late = await read(sessionId, {});
  proc.become("idle");
  const settled = await read(sessionId, {});
  expect(settled.activity).toBe("idle");
  expect(settled.messages.slice(0, -1)).toEqual(late.messages.slice(0, -1));
  proc = undefined;
  expect((await read(sessionId, {})).messages).toEqual(settled.messages);
  expect(settled.messages.map((message) => message.id)).toEqual([
    "u1",
    "agent:u1",
    "u2",
    "agent:u2",
    "u3",
    "u4",
    "agent:u4",
  ]);
});

it("hands one followed Pi conversation from live rows to its settled file", async () => {
  await appendFile(
    path,
    user("u1", 1, "Ask") + assistant("a1", 2, [text("Answer")]),
  );
  proc = owner("idle");
  const start = await follow(sessionId, {});
  // One observer stays attached, so its rows cross the boundary in memory.
  const release = await observe();
  try {
    proc.become("in-turn");
    proc.say(echo("queue-2", 3, "Next"));
    // Without YA's extension a reply is saved under Pi's node ID instead.
    proc.say(reply("pi-minted", 5, "Working on it"));
    const live = await follow(sessionId, { after: start.cursor });
    expect(shown(live.conversation!)).toEqual([
      "user: Ask",
      "agent: Answer",
      "user: Next",
      "agent: Working on it",
    ]);
    await appendFile(
      path,
      user("u2", 4, "Next") +
        node("message", "a2", 5, {
          message: { role: "assistant", content: [text("Working on it")] },
        }),
    );
    const waiting = follow(sessionId, { after: live.cursor });
    proc.become("idle");
    const settled = await waiting;
    expect(settled).toMatchObject({ changed: true, reset: true });
    expect(settled.conversation!.activity).toBe("idle");
    expect(shown(settled.conversation!)).toEqual(shown(live.conversation!));

    // An accepted prompt Pi has not saved yet is not dropped by an idle read.
    proc.say(echo("queue-3", 6, "Queued"));
    changed();
    const queued = await follow(sessionId, { after: settled.cursor });
    expect(shown(queued.conversation!).at(-1)).toBe("user: Queued");
  } finally {
    release();
  }
});

it("never shows a prompt from before a compaction after it", async () => {
  await appendFile(
    path,
    user("u1", 2, "Before") +
      assistant("a1", 3, [text("Answered")]) +
      node("compaction", "c1", 6, {
        summary: "SUMMARY",
        firstKeptEntryId: "a1",
        tokensBefore: 1000,
      }),
  );
  const history = [
    echo("queue-1", 1, "Before"),
    reply("ya-a1", 3, "Answered"),
    // Set aside by an interrupt: Pi gets it with the next prompt.
    echo("queue-2", 4, "Held steer"),
  ];
  for (const state of ["idle", "in-turn"]) {
    proc = owner(state, history);
    const tail = await read(sessionId, { tailCompactions: "1" });
    expect(said(tail)).toEqual([]);
    expect(tail.coverage.earlierOutsideScope).toBe("yes");
    expect(said(await read(sessionId, {}))).toEqual([
      "user: Before",
      "agent: Answered",
      "user: Held steer",
    ]);
  }
  history.push(echo("queue-3", 7, "Before"));
  await appendFile(path, user("u2", 8, "Held steer\n\nBefore"));
  expect(said(await read(sessionId, { tailCompactions: "1" }))).toEqual([
    "user: Held steer\n\nBefore",
  ]);
  expect(said(await read(sessionId, {}))).toEqual([
    "user: Before",
    "agent: Answered",
    "user: Held steer\n\nBefore",
  ]);
});

it("keeps a refusal notice only the live stream holds, beside its prompt", async () => {
  await appendFile(path, user("u1", 2, "Think hard"));
  proc = owner("idle", [
    echo("queue-1", 1, "Think hard"),
    reply("ya-dropped", 3, "Stale"),
    // Recorded in the file, but Pi did not say under which ID.
    reply("pi-effort-retry-3000", 3, "Sent again"),
    reply("pi-effort-retry-unsaved-4000", 4, "Not sent again"),
  ]);
  const release = await observe();
  try {
    expect(shown(await read(sessionId, {}))).toEqual([
      "user: Think hard",
      "agent: Not sent again",
    ]);
    proc.say(echo("queue-2", 5, "Next"));
    await appendFile(
      path,
      user("u2", 6, "Next") + assistant("a2", 7, [text("Answer")]),
    );
    changed();
    expect(shown(await read(sessionId, {}))).toEqual([
      "user: Think hard",
      "agent: Not sent again",
      "user: Next",
      "agent: Answer",
    ]);
  } finally {
    release();
  }
});

it("keeps a waiting prompt that an older saved prompt resembles", async () => {
  await appendFile(
    path,
    user("u1", 3, "continue") + assistant("a1", 4, [text("Step one")]),
  );
  // Its own echo has left the replay window.
  proc = owner("in-turn", [echo("queue-2", 3, "continue")]);
  expect(said(await read(sessionId, {})).at(-1)).toBe("user: continue");

  // Sent while Pi was still starting, so before the first prompt was saved.
  proc = owner("idle", [
    echo("queue-1", 1, "continue"),
    echo("queue-2", 2, "continue"),
    echo("queue-3", 2, "Something else"),
  ]);
  expect(said(await read(sessionId, {}))).toEqual([
    "user: continue",
    "agent: Step one",
    "user: continue",
    "user: Something else",
  ]);
});

it("shows an image-only steer once when Pi saves it with the next prompt", async () => {
  const saved = (data: string) => ({
    type: "image",
    data,
    mimeType: "image/png",
  });
  await appendFile(
    path,
    user("u1", 2, [text("Look"), saved("QUFB")]) +
      user("u2", 7, [text("carry on"), saved("QkJC"), saved("Q0ND")]),
  );
  proc = owner("in-turn", [
    echo("queue-1", 1, [text("Look"), image("QUFB")]),
    echo("queue-2", 3, [text(""), image("QkJC")]),
    echo("queue-3", 4, [text(""), image("RERE")]),
    echo("queue-4", 6, [text("carry on"), image("Q0ND")]),
  ]);
  // Only the steer whose image Pi has not saved is still waiting.
  const prompts = async () =>
    (await read(sessionId, {})).messages
      .filter((message) => message.role === "user")
      .map((message) => message.id);
  expect(await prompts()).toEqual(["u1", "u2", "queue-3"]);

  // Pi resizes large images and says so in the text, so their bytes differ.
  const note = "[Image: original 4000x4000, displayed at 2000x2000.]";
  await appendFile(
    path,
    user("u3", 9, [text(`more\n\n${note}`), saved("RQ==")]),
  );
  proc = owner("in-turn", [
    echo("queue-3", 4, [text(""), image("RERE")]),
    echo("queue-5", 8, "more"),
  ]);
  expect(await prompts()).toEqual(["u1", "u2", "u3"]);
});

it("wakes a follow when another program appends to a cold Pi file", async () => {
  await appendFile(
    path,
    user("u1", 1, "Ask") + assistant("a1", 2, [text("Answer")]),
  );
  const start = await follow(sessionId, {});
  const release = await observe();
  const waiting = follow(sessionId, { after: start.cursor });
  await appendFile(
    path,
    user("u2", 3, "From the terminal") +
      assistant("a2", 4, [text("Seen in YA")]),
  );
  changed();
  const woke = await waiting;
  release();
  expect(shown(woke.conversation!).slice(-2)).toEqual([
    "user: From the terminal",
    "agent: Seen in YA",
  ]);
});

it("pairs identified Pi prompts by their inputs, never by text", async () => {
  const named = (id: string, second: number, value: string, ids: string[]) =>
    node("message", id, second, {
      message: {
        role: "user",
        content: value,
        yaMessageId: ids.at(-1),
        ...(ids.length > 1 ? { yaInputMessageIds: ids } : {}),
      },
    });
  await appendFile(
    path,
    named("n1", 2, "continue", ["queue-1"]) +
      assistant("a1", 3, [text("Step one")]) +
      named("n2", 6, "Expanded review", ["queue-2"]) +
      named("n3", 9, "held steer\n\ncarry on", ["queue-3", "queue-4"]),
  );
  proc = owner("in-turn", [
    // The first prompt's echo has left replay; an identical one is waiting.
    echo("queue-2", 5, "/review"),
    echo("queue-3", 7, "held steer"),
    echo("queue-4", 8, "carry on"),
    echo("queue-5", 1, "continue"),
  ]);
  const prompts = (view: ApiConversation) =>
    view.messages
      .filter((message) => message.role === "user")
      .map((message) => message.id);
  const live = await read(sessionId, {});
  expect(prompts(live)).toEqual(["queue-1", "queue-2", "queue-4", "queue-5"]);
  expect(shown(live)).toEqual(
    expect.arrayContaining([
      "user: Expanded review",
      "user: held steer\n\ncarry on",
    ]),
  );
  proc = undefined;
  expect(prompts(await read(sessionId, {}))).toEqual([
    "queue-1",
    "queue-2",
    "queue-4",
  ]);
});
