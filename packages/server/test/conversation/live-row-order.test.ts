import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_TOOL_CORRELATION_FIELD,
  createCodexToolCorrelation,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import type { CodexSessionEntry } from "@yep-anywhere/shared";
import type { Message } from "@yep-anywhere/shared/transcript/message";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ApiConversation,
  createConversationRead,
} from "../../src/core-api/conversation.js";
import { ConversationSubscriptions } from "../../src/conversation/conversation-subscriptions.js";
import {
  codexSavedIds,
  mergeLiveRows,
  placeQueuedInputsAtDelivery,
} from "../../src/conversation/live-rows.js";
import { mergePiLiveRows } from "../../src/conversation/pi-live-handoff.js";
import { createProviderConversationSource } from "../../src/conversation/provider-conversation-source.js";
import { codexSavedCopies } from "../../src/sessions/codex-saved-copies.js";
import { inputTakenNotice } from "../../src/sdk/input-taken.js";
import type { AgentMessageQueue } from "../../src/sdk/messageQueue.js";
import {
  convertNotificationToSDKMessages,
  createLiveEventState,
} from "../../src/sdk/providers/codex-live-event-conversion.js";
import { CodexSessionReader } from "../../src/sessions/codex-reader.js";
import { PiSessionReader } from "../../src/sessions/pi-reader.js";
import { DurableClaudeSourceIndex } from "../../src/sessions/claude-durable-index.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { createClaudeTranscriptCache } from "../../src/sessions/claude-transcript-cache.js";
import { openCacheDatabase } from "../../src/storage/cache-sqlite.js";
import { createSessionSubscription } from "../../src/subscriptions.js";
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

/** `running` names a provider sharing the family whose file is not there yet. */
async function session(
  name: ProviderName,
  running?: ProviderName | "codex-oss" | "claude-gateway",
  reader = providers[name].reader(dir, "/test"),
  queue: AgentMessageQueue = new MessageQueue(),
) {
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
    provider: running ?? name,
    idleTimeoutMs: 600_000,
    queue,
    steerFn: async ({ text }) => text !== "Refused",
  });
  const events: ProcessEvent[] = [];
  process.subscribe((event) => {
    events.push(event);
  });
  let owner: Process | undefined = process;
  const subscriptions = new ConversationSubscriptions(
    createProviderConversationSource({
      readerFactory: () => reader,
      resolve: async () =>
        running
          ? undefined
          : {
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
            },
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
    take: (id: string) => {
      for (const message of provider.taken(id)) native.push(message);
    },
    steer: (id: string, text: string) =>
      process.queueMessage({ uuid: id, tempId: `temp-${id}`, text }),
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

it("holds the first steer after a server reattaches to a reporting provider", async () => {
  const queue = Object.assign(new MessageQueue(), { reportsTakenInputs: true });
  const s = await session("codex", undefined, undefined, queue);
  await s.save(...codex.user("p1", 0, "Start"));
  s.steer("s1", "Steer");
  await s.reply("a1", 2, "In flight");
  expect(turns(await s.read())).toEqual(["Start", "> In flight", "Steer"]);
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

/** Codex records the ID it streams an item under once the item completes. */
const recorded = (second: number, item: object) => ({
  type: "event_msg",
  timestamp: time(second),
  payload: { type: "item_completed", turn_id: "turn", item },
});
const boundary = (uuid: string, second: number): SDKMessage => ({
  type: "system",
  subtype: "compact_boundary",
  uuid,
  timestamp: time(second),
});
const toolCount = (view: ApiConversation) =>
  view.messages
    .flatMap(({ content }) => content)
    .reduce(
      (total, part) => total + (part.kind === "activity" ? part.toolCount : 0),
      0,
    );
const command = (id: string) =>
  ["item/started", "item/completed"].flatMap((method) =>
    codexItem(method, {
      type: "commandExecution",
      id,
      command: "npm test",
      status: method === "item/started" ? "inProgress" : "completed",
      aggregatedOutput: "ok",
      exitCode: 0,
    }),
  );
const execCall = (id: string, second: number) => ({
  type: "response_item",
  timestamp: time(second),
  payload: {
    type: "custom_tool_call",
    name: "exec",
    call_id: id,
    input: 'await tools.exec_command({cmd: "npm test"});',
    internal_chat_message_metadata_passthrough: { turn_id: "turn" },
  },
});

it("shows a Codex compaction and code-mode command once under either ID", async () => {
  const s = await session("codex");
  await s.save(
    ...codex.user("p1", 1, "Old prompt"),
    ...codex.compaction(5),
    recorded(5, { type: "ContextCompaction", id: "compact" }),
  );
  // Codex reports the boundary after it writes it, under its own ID.
  await s.emit(boundary("compact-turn", 6));
  at(8);
  await s.emit(...command("exec-1"));
  await s.save(
    ...codex.user("p2", 7, "New prompt"),
    execCall("call-1", 8),
    recorded(8, { type: "CommandExecution", id: "exec-1" }),
  );
  await s.reply("a2", 9, "New answer");
  // Counted twice, the boundary would leave the prompt before the window.
  const view = await s.read("1");
  expect(turns(view)).toEqual(["New prompt", "> New answer"]);
  expect(toolCount(view)).toBe(1);
});

it("keeps a live Codex command beside an unrelated later saved row", async () => {
  const s = await session("codex");
  at(2);
  await s.emit(...command("exec-1"));
  await s.save(
    ...codex.user("p1", 1, "Prompt"),
    execCall("call-other", 2),
    recorded(2, { type: "CommandExecution", id: "exec-other" }),
    ...codex.assistant("a1", 3, "Later"),
  );
  expect(toolCount(await s.read())).toBe(2);
});

it("pairs a Codex compaction with one of its own turn, never just a near one", async () => {
  const s = await session("codex");
  const turn = (turn_id: string, second: number) => ({
    type: "event_msg",
    timestamp: time(second),
    payload: {
      type: "task_started",
      turn_id,
      model_context_window: 1000,
      collaboration_mode_kind: "default",
    },
  });
  // No recorded item ID, as from an older Codex: the turn still names it.
  await s.save(
    ...codex.user("p1", 1, "First"),
    turn("one", 4),
    ...codex.compaction(5),
    ...codex.assistant("a1", 6, "Kept"),
  );
  await s.emit(boundary("codex-compaction-one", 6));
  expect(turns(await s.read("1"))).toEqual(["> Kept"]);
  // A second compaction 2 s later is new, and starts a window of its own.
  await s.emit(boundary("codex-compaction-two", 7));
  await s.reply("a2", 8, "Newest");
  expect(turns(await s.read("1"))).toEqual(["> Newest"]);
});

describe("a Claude steer queued before a compaction and taken after it", () => {
  const history = (removal: object) => [
    ...claude.user("p1", 1, "Old prompt"),
    claude.queue!(2, "Steer"),
    ...claude.assistant("a1", 3, "Old answer"),
    ...claude.compaction(5),
    ...claude.assistant("a2", 6, "Still working"),
    { ...claude.steer("s1", 6, "Steer")[0], ...removal },
    // The same moment as the delivery: only the file's order tells.
    ...claude.assistant("a3", 6, "Changed"),
  ];
  const recent = ["> Still working", "Steer", "> Changed"];

  it.each([
    ["the same time as its answer", {}],
    ["no time", { timestamp: undefined }],
    ["a time before the compaction", { timestamp: time(1) }],
  ])("shows with its answer when its delivery has %s", async (_, removal) => {
    const database = openCacheDatabase({ dataDir: join(dir, "profile") });
    const cache = createClaudeTranscriptCache(database);
    const indexed = vi.spyOn(DurableClaudeSourceIndex.prototype, "window");
    try {
      const s = await session(
        "claude",
        undefined,
        new ClaudeSessionReader({ sessionDir: dir, transcriptCache: cache }),
      );
      const rows = history(removal);
      // Indexed whole, then in parts, then as a delta on the saved index.
      await s.save(...rows.slice(0, 5));
      s.detach();
      expect(turns(await s.read("1"))).toEqual(["> Still working"]);
      await s.save(...rows.slice(5));
      expect(turns(await s.read("1"))).toEqual(recent);
      expect(turns(await s.read("2"))).toEqual([
        "Old prompt",
        "> Old answer | Still working",
        "Steer",
        "> Changed",
      ]);
      await s.save(...claude.assistant("a4", 7, "Done"));
      expect(turns(await s.read("1"))).toEqual([
        ...recent.slice(0, 2),
        "> Changed | Done",
      ]);
      expect(indexed).toHaveBeenCalled();
    } finally {
      indexed.mockRestore();
      await cache.close();
      database.close();
    }
  });

  it("stays out of a later window", async () => {
    const s = await session("claude");
    await s.save(...history({}), ...claude.compaction(8));
    await s.save(...claude.user("p9", 9, "Newest"));
    s.detach();
    expect(turns(await s.read("1"))).toEqual(["Newest"]);
  });
});

it("drops a cancelled steer from an open source and tells no web client", async () => {
  const s = await session("codex");
  await s.save(...codex.user("p1", 0, "Start"));
  await s.prompt("p1", "Start");
  await s.observe();
  const emitted: unknown[] = [];
  const web = createSessionSubscription(s.process, (...args) => {
    emitted.push(args);
  });
  s.steer("s1", "Refused");
  // The refused steer waits in the queue, where it can be cancelled.
  await vi.waitFor(() => expect(s.process.queueDepth).toBe(1));
  expect(turns(await s.read())).toEqual(["Start", "Refused"]);
  expect(await s.process.cancelUnconfirmedSteerMessage("temp-s1")).toBe(true);
  expect(turns(await s.read())).toEqual(["Start"]);
  expect(
    s.process.getInputOrderedHistory().map(({ uuid }) => uuid),
  ).not.toContain("s1");
  web.cleanup();
  expect(JSON.stringify(emitted)).toContain("Refused");
  expect(JSON.stringify(emitted)).not.toContain("inputs-");
});

it("does not count an input notice as provider activity", async () => {
  const s = await session("codex");
  await s.reply("a1", 1, "Hello");
  const before = s.process.lastProviderMessageTime;
  at(30);
  s.process.queueMessage({ uuid: "p1", text: "Hi" }, { allowSteer: false });
  s.take("p1");
  await vi.waitFor(() =>
    expect(s.process.getInputPlacement("p1")?.waiting).toBe(false),
  );
  expect(s.process.lastProviderMessageTime).toEqual(before);
});

it.each([
  ["the same time", time(5)],
  ["a later time", time(9)],
  ["no readable time", "unreadable"],
])(
  "leaves a row before a live compaction out when it has %s",
  async (_, timestamp) => {
    for (const name of ["claude", "codex"] as const) {
      parent = null;
      const s = await session(name);
      const { provider: p } = s;
      const say = (uuid: string, text: string, stamp: string) =>
        s.emit({
          type: "assistant",
          uuid,
          timestamp: stamp,
          message: { role: "assistant", content: [{ type: "text", text }] },
        });
      await s.save(...p.user("p1", 1, "Old prompt"), ...p.compaction(5));
      if (name === "codex")
        await s.save(recorded(5, { type: "ContextCompaction", id: "compact" }));
      await say("old", "Before", timestamp);
      await s.emit(boundary(name === "codex" ? "compact-turn" : "boundary", 5));
      // A skewed clock must not hide what followed the compaction either.
      await say("new", "After", time(4));
      await s.observe();
      expect(turns(await s.read("1"))).toEqual(["> After"]);
      // Settling removes saved rows from memory, but not that evidence.
      await s.emit({ type: "result", session_id: sessionId });
      expect(turns(await s.read("1"))).toEqual(["> After"]);
      expect(turns(await s.read("2"))).toEqual([
        "Old prompt",
        "> Before | After",
      ]);
    }
  },
);

it.each([
  ["codex", "codex-oss"],
  ["claude", "claude-gateway"],
] as const)(
  "reads a new %s-family %s session before its file is known",
  async (name, running) => {
    const s = await session(name, running);
    await s.prompt("p1", "Hello");
    await s.reply("a1", 1, "Hi");
    const view = await s.read();
    expect(turns(view)).toEqual(["Hello", "> Hi"]);
    expect(view.coverage.earlierOutsideScope).toBe("unknown");
  },
);

it("does not pair ambiguous concurrent Codex exec calls and reconciles tool use and result separately", () => {
  const concurrentEntries = [
    {
      type: "event_msg",
      timestamp: time(1),
      payload: { type: "task_started", turn_id: "turn-1" },
    },
    {
      type: "response_item",
      timestamp: time(2),
      payload: {
        type: "custom_tool_call",
        name: "exec",
        call_id: "call-1",
        input: "exit 1",
        internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
      },
    },
    {
      type: "response_item",
      timestamp: time(3),
      payload: {
        type: "custom_tool_call",
        name: "exec",
        call_id: "call-2",
        input: "echo ok",
        internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
      },
    },
    {
      type: "event_msg",
      timestamp: time(4),
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: { type: "CommandExecution", id: "cmd-1" },
      },
    },
  ] as unknown as CodexSessionEntry[];
  const concurrentCopies = codexSavedCopies(concurrentEntries, []);
  expect(concurrentCopies.byStreamedToolId.size).toBe(0);

  // When a single open exec call is unambiguous, tool_use and tool_result pair independently.
  const singleEntries = [
    concurrentEntries[0]!,
    concurrentEntries[1]!,
    concurrentEntries[3]!,
  ] as CodexSessionEntry[];
  const singleCopies = codexSavedCopies(singleEntries, []);
  expect(singleCopies.byStreamedToolId.get("cmd-1")).toBe("call-1");
  const liveUse: Message = {
    uuid: "live-use-1",
    type: "assistant",
    timestamp: time(2),
    [CODEX_TOOL_CORRELATION_FIELD]: createCodexToolCorrelation(
      "command_execution",
      "turn-1",
      "cmd-1",
    ),
  };
  const liveResult: Message = {
    uuid: "live-result-1",
    type: "user",
    timestamp: time(4),
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "cmd-1",
          content: "boom",
          is_error: true,
        },
      ],
    },
    [CODEX_TOOL_CORRELATION_FIELD]: createCodexToolCorrelation(
      "command_execution",
      "turn-1",
      "cmd-1",
    ),
  };
  const live = new Map([
    ["live-use-1", { message: liveUse }],
    ["live-result-1", { message: liveResult }],
  ]);
  const savedIds = codexSavedIds(singleCopies, live);
  expect(savedIds.get("live-use-1")).toBe("call-1");
  expect(savedIds.get("live-result-1")).toBe("call-1-result");
  const merged = mergeLiveRows(
    {
      messages: [{ uuid: "call-1", type: "assistant", timestamp: time(2) }],
      prefixOmitted: false,
    },
    live,
    savedIds,
  );
  // Saved tool_use replaces live-use-1; unsaved live-result-1 stays visible and rebinds to call-1.
  expect(merged.map((m) => m.uuid)).toEqual(["call-1", "live-result-1"]);
  expect(merged[1]?.message?.content).toEqual([
    {
      type: "tool_result",
      tool_use_id: "call-1",
      content: "boom",
      is_error: true,
    },
  ]);
});

it("does not let a later turn's task_started claim an unnamed earlier Codex compaction", () => {
  const entries = [
    { type: "compacted", timestamp: time(1), payload: { message: "earlier" } },
    {
      type: "event_msg",
      timestamp: time(2),
      payload: { type: "task_started", turn_id: "turn-2" },
    },
  ] as unknown as CodexSessionEntry[];
  const copies = codexSavedCopies(entries, [
    {
      uuid: "codex-compacted-1",
      type: "system",
      subtype: "compact_boundary",
      timestamp: time(1),
    },
  ]);
  expect(copies.compactionsByTurn.size).toBe(0);
});

it("keeps a Pi reply observed after a shared compaction boundary after that boundary despite an earlier timestamp", () => {
  const boundary: Message = {
    uuid: "compact-1",
    type: "system",
    subtype: "compact_boundary",
    timestamp: time(20),
  };
  const replyAfterBoundary: Message = {
    uuid: "reply-after",
    type: "assistant",
    timestamp: time(10),
    message: { role: "assistant", content: "After compaction" },
  };
  const merged = mergePiLiveRows(
    { messages: [boundary], prefixOmitted: true },
    new Map([
      ["compact-1", { message: boundary }],
      ["reply-after", { message: replyAfterBoundary }],
    ]),
  );
  expect(merged.map((m) => m.uuid)).toEqual(["compact-1", "reply-after"]);
});

it("orders Claude steers sharing an anchor by their removal order rather than enqueue order", () => {
  const ordered = placeQueuedInputsAtDelivery([
    {
      uuid: "steer-a",
      type: "user",
      timestamp: time(1),
      queueDeliveredAfterId: "anchor",
      queueDeliveredOrder: 20,
    },
    {
      uuid: "steer-b",
      type: "user",
      timestamp: time(2),
      queueDeliveredAfterId: "anchor",
      queueDeliveredOrder: 10,
    },
    { uuid: "anchor", type: "assistant", timestamp: time(3) },
    { uuid: "answer", type: "assistant", timestamp: time(5) },
  ]);
  expect(ordered.map((m) => m.uuid)).toEqual([
    "anchor",
    "steer-b",
    "steer-a",
    "answer",
  ]);
});
