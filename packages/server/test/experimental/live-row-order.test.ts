import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ApiConversation,
  createConversationRead,
} from "../../src/core-api/conversation.js";
import { ConversationSubscriptions } from "../../src/experimental/conversation-subscriptions.js";
import { createProviderConversationSource } from "../../src/experimental/provider-conversation-source.js";
import { inputTakenNotice } from "../../src/sdk/input-taken.js";
import {
  convertNotificationToSDKMessages,
  createLiveEventState,
} from "../../src/sdk/providers/codex-live-event-conversion.js";
import { CodexSessionReader } from "../../src/sessions/codex-reader.js";
import { PiSessionReader } from "../../src/sessions/pi-reader.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import type { ISessionReader } from "../../src/sessions/types.js";
import {
  createControllableIterator,
  MessageQueue,
  Process,
  type ProcessEvent,
  type SDKMessage,
} from "../process.test-support.js";
import { closeTestDiscoveryDatabases } from "../utils/session-metadata-database.js";

const sessionId = "019e0000-0000-7000-8000-000000000001";
const time = (second: number) =>
  new Date(Date.UTC(2026, 11, 22, 10, 0, second)).toISOString();
/** Moves the clock `Process` stamps its echoes with. */
const at = (second: number) => vi.setSystemTime(time(second));

/** What each provider saves, and how it reports taking an input. */
interface Provider {
  file: string;
  header?: object;
  reader(dir: string, projectPath: string): ISessionReader;
  user(id: string, second: number, text: string): object[];
  assistant(id: string, second: number, text: string): object[];
  compaction(second: number): object[];
  /** Claude saves a steer when it is queued, and again when a turn takes it. */
  queue?(second: number, text: string): object;
  steer(id: string, second: number, text: string): object[];
  taken(id: string): SDKMessage[];
}

let parent: string | null;
const chained = (id: string, record: object, key: string) => {
  const linked = { ...record, [key]: parent };
  parent = id;
  return linked;
};

const claudeRow = (id: string, second: number, fields: object) =>
  chained(
    id,
    { uuid: id, sessionId, timestamp: time(second), ...fields },
    "parentUuid",
  );
const claude: Provider = {
  file: `${sessionId}.jsonl`,
  reader: (dir) => new ClaudeSessionReader({ sessionDir: dir }),
  user: (id, second, content) => [
    claudeRow(id, second, { type: "user", message: { role: "user", content } }),
  ],
  assistant: (id, second, text) => [
    claudeRow(id, second, {
      type: "assistant",
      message: {
        id: `msg-${id}`,
        role: "assistant",
        content: [{ type: "text", text }],
      },
    }),
  ],
  compaction: (second) => [
    claudeRow("boundary", second, {
      type: "system",
      subtype: "compact_boundary",
      content: "Conversation compacted",
    }),
  ],
  queue: (second, content) => ({
    type: "queue-operation",
    operation: "enqueue",
    sessionId,
    content,
    timestamp: time(second),
  }),
  steer: (commandUuid, second) => [
    {
      type: "queue-operation",
      operation: "remove",
      sessionId,
      commandUuid,
      timestamp: time(second),
    },
  ],
  taken: (id) => [
    {
      type: "command_lifecycle",
      state: "started",
      command_uuid: id,
      session_id: sessionId,
    } as unknown as SDKMessage,
  ],
};

const codexState = createLiveEventState();
const codexItem = (method: string, item: object) =>
  convertNotificationToSDKMessages(
    { method, params: { threadId: sessionId, turnId: "turn", item } },
    sessionId,
    new Map(),
    codexState,
  );
const codex: Provider = {
  file: `rollout-2026-12-22T10-00-00-${sessionId}.jsonl`,
  header: {
    type: "session_meta",
    timestamp: time(0),
    payload: { id: sessionId, cwd: "/test", timestamp: time(0) },
  },
  reader: (dir) =>
    new CodexSessionReader({ sessionsDir: dir, dataDir: join(dir, "data") }),
  user: (client_id, second, message) => [
    {
      type: "event_msg",
      timestamp: time(second),
      payload: { type: "user_message", message, client_id },
    },
  ],
  assistant: (id, second, text) => [
    {
      type: "response_item",
      timestamp: time(second),
      payload: {
        type: "message",
        role: "assistant",
        id,
        content: [{ type: "output_text", text }],
      },
    },
  ],
  compaction: (second) => [
    {
      type: "compacted",
      timestamp: time(second),
      payload: { message: "summary" },
    },
  ],
  steer: (id, second, text) => codex.user(id, second, text),
  taken: (id) =>
    ["item/started", "item/completed"].flatMap((method) =>
      codexItem(method, {
        type: "userMessage",
        id: `item-${id}`,
        clientId: id,
        content: [],
      }),
    ),
};

const piRow = (type: string, id: string, second: number, fields: object) =>
  chained(id, { type, id, timestamp: time(second), ...fields }, "parentId");
const pi: Provider = {
  file: `--test--/2026-12-22T10-00-00-000Z_${sessionId}.jsonl`,
  header: {
    type: "session",
    version: 3,
    id: sessionId,
    cwd: "/test",
    timestamp: time(0),
  },
  reader: (dir, projectPath) =>
    new PiSessionReader({ sessionsDir: dir, projectPath }),
  user: (yaMessageId, second, content) => [
    piRow("message", `node-${yaMessageId}`, second, {
      message: { role: "user", yaMessageId, content },
    }),
  ],
  assistant: (yaMessageId, second, text) => [
    piRow("message", `node-${yaMessageId}`, second, {
      message: {
        role: "assistant",
        yaMessageId,
        content: [{ type: "text", text }],
      },
    }),
  ],
  compaction: (second) => [
    piRow("compaction", "boundary", second, {
      summary: "SUMMARY",
      firstKeptEntryId: parent,
      tokensBefore: 1000,
    }),
  ],
  steer: (id, second, text) => pi.user(id, second, text),
  taken: (id) => [inputTakenNotice(sessionId, [id])],
};

const providers = { claude, codex, pi };
type ProviderName = keyof typeof providers;

async function session(name: ProviderName) {
  const provider = providers[name];
  const path = join(dir, provider.file);
  await mkdir(join(path, ".."), { recursive: true });
  const save = (...records: object[]) =>
    appendFile(path, records.map((row) => `${JSON.stringify(row)}\n`).join(""));
  await writeFile(path, "");
  if (provider.header) await save(provider.header);
  const native = createControllableIterator();
  const process = new Process(native.iterator, {
    projectPath: "/test",
    projectId: toUrlProjectId("/test"),
    sessionId,
    provider: name,
    idleTimeoutMs: 600_000,
    queue: new MessageQueue(),
    steerFn: async () => true,
  });
  const events: ProcessEvent[] = [];
  process.subscribe((event) => {
    events.push(event);
  });
  const reader = provider.reader(dir, "/test");
  let owner: Process | undefined = process;
  const subscriptions = new ConversationSubscriptions(
    createProviderConversationSource({
      readerFactory: () => reader,
      resolve: async () => ({
        sessionId,
        nativeStorageScope: dir,
        catalogFamily: name,
        storeKey: dir,
        projectId: toUrlProjectId("/test"),
        projectPath: "/test",
        projectIdentityKey: "/test",
        updatedAt: time(0),
        fidelity: "tail",
        sourceVersion: "fixture",
        location: { kind: "file", path },
      }),
      getProcess: () => owner,
      watch: () => () => {},
    }),
  );
  const read = createConversationRead(subscriptions);
  let marks = 0;
  const opened = {
    provider,
    process,
    events,
    save,
    read: (tailCompactions = "2") => read(sessionId, { tailCompactions }),
    /** Publishes provider output, and waits until `Process` handled it. */
    async emit(...messages: SDKMessage[]) {
      const mark = `mark-${marks++}`;
      for (const message of messages) native.push(message);
      native.push({ type: "system", subtype: "status", uuid: mark });
      await vi.waitFor(() =>
        expect(
          events.some(
            (event) => event.type === "message" && event.message.uuid === mark,
          ),
        ).toBe(true),
      );
    },
    reply: (id: string, second: number, text: string) =>
      opened.emit({
        type: "assistant",
        uuid: id,
        timestamp: time(second),
        message: { role: "assistant", content: [{ type: "text", text }] },
      }),
    async prompt(id: string, text: string) {
      process.queueMessage({ uuid: id, text }, { allowSteer: false });
      await opened.emit(...provider.taken(id));
    },
    steer: (id: string, text: string) =>
      process.queueMessage({ uuid: id, text }),
    /** Keeps the source open, so rows stay in memory across a read. */
    observe: () =>
      new Promise<void>((resolve) => {
        closing.push(
          subscriptions.subscribe(
            { sessionId, maxMessages: 20, anchorMessageId: null },
            "observer",
            { send: () => resolve(), close() {} },
          ),
        );
      }),
    detach() {
      owner = undefined;
    },
  };
  closing.push(async () => {
    subscriptions.close();
    native.finish();
    await process.abort();
    await reader.close?.();
  });
  return opened;
}

let dir: string;
let closing: (() => unknown)[];
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(0);
  parent = null;
  closing = [];
  dir = await mkdtemp(join(tmpdir(), "ya-live-order-"));
});
afterEach(async () => {
  for (const close of closing) await close();
  vi.useRealTimers();
  closeTestDiscoveryDatabases();
  await rm(dir, { recursive: true, force: true });
});

/** Each row's text under the prompt it follows, without the working marker. */
const turns = (view: ApiConversation) => {
  const said: string[] = [];
  let prompt = "none";
  for (const message of view.messages) {
    const text = message.content
      .flatMap((content) => (content.kind === "text" ? [content.text] : []))
      .join(" | ");
    if (message.role === "user") {
      prompt = message.id;
      said.push(text);
    } else if (text) {
      expect(message.id).toBe(
        prompt === "none" ? message.id : `agent:${prompt}`,
      );
      said.push(`> ${text}`);
    }
  }
  return said;
};

describe.each(["claude", "codex", "pi"] as const)("%s", (name) => {
  it("leaves replayed rows from before a compaction out of the window after it", async () => {
    const s = await session(name);
    const { provider: p } = s;
    at(1);
    await s.prompt("p1", "Old prompt");
    await s.reply("a1", 2, "Old answer");
    await s.save(
      ...p.user("p1", 1, "Old prompt"),
      ...p.assistant("a1", 2, "Old answer"),
      ...p.compaction(5),
    );
    at(6);
    await s.prompt("p2", "New prompt");
    await s.save(...p.user("p2", 6, "New prompt"));
    await s.reply("a2", 7, "New answer");

    const recent = ["New prompt", "> New answer"];
    const all = ["Old prompt", "> Old answer", ...recent];
    await s.observe();
    expect(turns(await s.read("1"))).toEqual(recent);
    expect(turns(await s.read("2"))).toEqual(all);
    await s.save(...p.assistant("a2", 7, "New answer"));
    s.detach();
    expect(turns(await s.read("1"))).toEqual(recent);
    expect(turns(await s.read("2"))).toEqual(all);
  });

  it("orders a steer where the provider took it, live and after reload", async () => {
    const s = await session(name);
    const { provider: p } = s;
    at(1);
    await s.prompt("p1", "Start");
    await s.save(...p.user("p1", 1, "Start"));
    await s.reply("a1", 2, "First");
    await s.observe();
    at(3);
    s.steer("s1", "Change course");
    // Already on its way when the steer was sent.
    await s.reply("a2", 4, "In flight");
    const waiting = ["Start", "> First | In flight", "Change course"];
    expect(turns(await s.read())).toEqual(waiting);

    at(5);
    await s.emit(...p.taken("s1"));
    await s.reply("a3", 6, "Changed");
    const answered = [...waiting, "> Changed"];
    const live = await s.read();
    expect(turns(live)).toEqual(answered);
    expect(live.messages.at(-1)?.id).toBe("agent:s1");

    await s.save(...p.assistant("a1", 2, "First"));
    if (p.queue) await s.save(p.queue(3, "Change course"));
    await s.save(
      ...p.assistant("a2", 4, "In flight"),
      ...p.steer("s1", 5, "Change course"),
      ...p.assistant("a3", 6, "Changed"),
    );
    await s.emit({ type: "result", session_id: sessionId });
    expect(s.process.state.type).toBe("idle");
    expect(turns(await s.read())).toEqual(answered);
    s.detach();
    expect(turns(await s.read())).toEqual(answered);
  });

  it("replays the same order to a source opened after the steer was taken", async () => {
    const s = await session(name);
    const { provider: p } = s;
    at(1);
    await s.prompt("p1", "Start");
    await s.save(...p.user("p1", 1, "Start"));
    at(2);
    s.steer("s1", "First steer");
    s.steer("s2", "Second steer");
    await s.reply("a1", 3, "In flight");
    at(4);
    await s.emit(...p.taken("s1"));
    await s.reply("a2", 5, "First done");
    expect(turns(await s.read())).toEqual([
      "Start",
      "> In flight",
      "First steer",
      "> First done",
      "Second steer",
    ]);
  });
});

it("keeps the published stream and replay as they were when steers are taken", async () => {
  const s = await session("codex");
  await s.prompt("p1", "Start");
  s.steer("s1", "Steer");
  await s.reply("a1", 2, "In flight");
  await s.emit(...codex.taken("s1"));
  await s.reply("a2", 3, "Changed");
  const published = s.events.flatMap((event) =>
    event.type === "message" && !event.message.uuid?.startsWith("mark-")
      ? [event.message.uuid]
      : [],
  );
  expect(published).toEqual(["p1", "s1", "a1", "a2"]);
  const ids = (messages: SDKMessage[]) =>
    messages.map(({ uuid }) => uuid).filter((id) => !id?.startsWith("mark-"));
  expect(ids(s.process.getMessageHistory())).toEqual(published);
  expect(ids(s.process.getInputOrderedHistory())).toEqual([
    "p1",
    "a1",
    "s1",
    "a2",
  ]);
  expect(JSON.stringify(s.process.getMessageHistory())).not.toContain(
    "input_taken",
  );
});

it("puts a steer its turn left untaken before the next turn", async () => {
  const s = await session("codex");
  await s.prompt("p1", "Start");
  await s.save(...codex.user("p1", 0, "Start"));
  await s.observe();
  s.steer("s1", "Too late");
  await s.reply("a1", 2, "Answer");
  await s.emit({ type: "result", session_id: sessionId });
  await s.prompt("p2", "Next");
  await s.reply("a2", 4, "Next answer");
  expect(turns(await s.read())).toEqual([
    "Start",
    "> Answer",
    "Too late",
    "Next",
    "> Next answer",
  ]);
});

it("keeps arrival order for a provider that never reports taking an input", async () => {
  const s = await session("codex");
  s.process.queueMessage({ uuid: "p1", text: "Start" }, { allowSteer: false });
  await s.save(...codex.user("p1", 0, "Start"));
  s.steer("s1", "Steer");
  await s.reply("a1", 2, "Reply");
  expect(turns(await s.read())).toEqual(["Start", "Steer", "> Reply"]);
});

it("keeps new live rows that share the boundary's time or cannot be read", async () => {
  const s = await session("claude");
  await s.save(
    ...claude.user("p1", 1, "Old prompt"),
    ...claude.compaction(5),
    ...claude.user("p2", 5, "New prompt"),
  );
  await s.reply("same", 5, "Same time");
  await s.emit({
    type: "assistant",
    uuid: "unreadable",
    timestamp: "unreadable",
    message: { role: "assistant", content: [{ type: "text", text: "None" }] },
  });
  expect(turns(await s.read("1"))).toEqual([
    "New prompt",
    "> Same time | None",
  ]);
});

it("keeps a steer still waiting across a compaction", async () => {
  const s = await session("codex");
  at(1);
  await s.prompt("p1", "Old prompt");
  at(2);
  s.steer("s1", "Steer");
  await s.save(...codex.user("p1", 1, "Old prompt"), ...codex.compaction(5));
  expect(turns(await s.read("1"))).toEqual(["Steer"]);
  at(6);
  await s.emit(...codex.taken("s1"));
  await s.reply("a1", 7, "Changed");
  expect(turns(await s.read("1"))).toEqual(["Steer", "> Changed"]);
});

it("shows a Codex compaction and code-mode command once under either ID", async () => {
  const s = await session("codex");
  await s.save(...codex.user("p1", 1, "Old prompt"), ...codex.compaction(5));
  // Codex reports the boundary just after it writes it, under its own ID.
  await s.emit({
    type: "system",
    subtype: "compact_boundary",
    uuid: "compact-turn",
    timestamp: time(6),
  });
  const command = {
    type: "commandExecution",
    id: "exec-1",
    command: "npm test",
    status: "completed",
    aggregatedOutput: "ok",
    exitCode: 0,
  };
  at(8);
  await s.emit(
    ...codexItem("item/started", { ...command, status: "inProgress" }),
    ...codexItem("item/completed", command),
  );
  await s.save(
    ...codex.user("p2", 7, "New prompt"),
    ...[
      {
        type: "function_call",
        name: "shell_command",
        call_id: "call-1",
        arguments: '{"command":"npm test"}',
      },
      { type: "function_call_output", call_id: "call-1", output: "ok" },
    ].map((payload) => ({
      type: "response_item",
      timestamp: time(8),
      payload,
    })),
  );
  await s.reply("a2", 9, "New answer");
  // Counted twice, the boundary would leave the prompt before the window.
  const view = await s.read("1");
  expect(turns(view)).toEqual(["New prompt", "> New answer"]);
  expect(
    view.messages.flatMap(({ content }) =>
      content.flatMap((part) =>
        part.kind === "activity" ? [part.toolCount] : [],
      ),
    ),
  ).toEqual([1]);
});
