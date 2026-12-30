import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitProjectBossNote, toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { readAntigravityAskQuestions } from "../../src/sessions/antigravity-ask-questions.js";
import { SUPERUSER } from "../../src/auth/principal.js";
import { CoreApiError } from "../../src/core-api/errors.js";
import { CoreApi } from "../../src/core-api/service.js";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import type { SDKMessage, UserMessage } from "../../src/sdk/types.js";
import type { ProjectBossService } from "../../src/services/ProjectBossService.js";
import { createProjectBossService } from "../../src/services/project-boss-runtime.js";
import {
  createControllableIterator,
  MessageQueue,
  Process,
} from "../process.test-support.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";

const project = toUrlProjectId("/work/app");
const MINUTE = 60_000;
const quiet = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let dir: string;
let metadata: SessionMetadataService;
let expiry: number | undefined;
let bosses: ProjectBossService;
let boss: Process;
let queue: MessageQueue;
let provider: ReturnType<typeof createControllableIterator>;
let steered: UserMessage[];
/** Whether the server has the boss's process, and what a resume does. */
let running: boolean;
let workerContentTime: Date | null;
let resume: (message: UserMessage, authorize: () => void) => Promise<unknown>;
let enabled: boolean;
let humanTurns: number;
let applyEffort: () => Promise<void>;

async function startBoss(name: "claude" | "codex" | "antigravity" = "claude") {
  dir = await mkdtemp(join(tmpdir(), "project-boss-process-"));
  metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  steered = [];
  running = true;
  workerContentTime = null;
  expiry = undefined;
  enabled = true;
  humanTurns = 0;
  applyEffort = async () => {};
  provider = createControllableIterator();
  queue = new MessageQueue();
  boss = new Process(provider.iterator, {
    projectPath: "/work/app",
    projectId: project,
    sessionId: "boss",
    provider: name,
    queue,
    setEffortFn: () => applyEffort(),
    setModelFn: async () => {},
    steerFn: async (message) => {
      steered.push(message);
      return true;
    },
    prepareInputFn: (id, message, commands) =>
      bosses.prepareInput(id, project, message, commands, () => "commands"),
    noteSettledFn: (id, note, read) => bosses.noteSettled(id, note, read),
  });
  bosses = createProjectBossService({
    metadata,
    settings: {
      getSetting: () => ({ enabled }),
      onSettingsChanged: () => {},
    } as never,
    supervisor: () =>
      ({
        promptCacheExpiresAt: () => expiry,
        getProcessForSession: (id: string) =>
          id === "worker" && workerContentTime
            ? {
                lastProviderContentTime: workerContentTime,
                state: { type: "idle" },
                getDeferredQueueSummary: () => [],
              }
            : running && id === "boss"
              ? boss
              : undefined,
        resumeSession: (
          _id: string,
          _path: string,
          message: UserMessage,
          _mode: undefined,
          _model: undefined,
          options: { authorizeResume(): void },
        ) => resume(message, options.authorizeResume),
      }) as never,
    core: () =>
      ({
        read: async () => ({
          provider: name,
          projectId: project,
          updatedAt: new Date().toISOString(),
        }),
      }) as never,
    conversationFiles: () =>
      ({ pathOf: () => undefined, refreshSoon: () => {} }) as never,
    relationships: {
      createdSessionCandidates: () => new Map(),
      createdSessionParents: () => new Map(),
    },
    projectPath: async () => "/work/app",
    projectName: () => "App",
  });
  boss.subscribe((event) => {
    if (event.type === "user-turn-accepted") humanTurns += 1;
    if (event.type === "state-change" && event.state.type === "idle")
      activity("boss", "idle");
  });
  await bosses.addMember("worker", project);
  const start = bosses.prepareInput(
    "boss",
    project,
    { text: "/boss begin" },
    [],
    () => "commands",
  );
  bosses.noteSettled("boss", start.heldNote!.id, true);
  boss.queueMessage({ text: "work on this" }, { allowSteer: false });
  expect(await read()).toBe("work on this");
  expect(boss.state.type).toBe("in-turn");
}

afterEach(async () => {
  bosses.dispose();
  provider.finish();
  await boss.abort();
  vi.useRealTimers();
  closeTestDiscoveryDatabases();
  await rm(dir, { recursive: true, force: true });
});

function activity(sessionId: string, state: "in-turn" | "idle") {
  bosses.observe({
    type: "process-state-changed",
    sessionId,
    projectId: project,
    activity: state,
    timestamp: "",
  });
}

function workerEndsTurn() {
  activity("worker", "in-turn");
  activity("worker", "idle");
}

/** The next message its provider takes. */
async function read(): Promise<string> {
  const { value } = await queue[Symbol.asyncIterator]().next();
  return String(value?.message.content);
}

async function bossEndsTurn() {
  provider.push({ type: "result", session_id: "boss" } as SDKMessage);
  await quiet(0);
}

const FULL = "[YA-DONE scope=all]\nSummary: Verified build-boot.\n[/YA-DONE]";
it.each([
  ["antigravity", "a summary", FULL, " — Verified build-boot."],
  ["codex", "a summary", FULL, " — Verified build-boot."],
  ["claude", "a summary", FULL, " — Verified build-boot."],
  ["claude", "only the marker", "No defects.\n\n[YA-DONE scope=all]", ""],
] as const)(
  "wakes a live %s boss after a late completion with %s despite a cold-start ban",
  async (name, _form, content, told) => {
    await startBoss(name);
    await bossEndsTurn();
    await metadata.updateMetadata("boss", { autoResumeDisabled: true });
    workerEndsTurn();
    await quiet(12_000); // The ordinary digest is already scheduled.
    const id = "c0ffee00-0000-4000-8000-000000000210";
    const logs = join(dir, "brain", id, ".system_generated", "logs");
    const scope = join(dir, "conversations");
    await mkdir(logs, { recursive: true });
    await mkdir(scope);
    const record = {
      step_index: 42,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: new Date().toISOString(),
      content,
    };
    await writeFile(
      join(logs, "transcript_full.jsonl"),
      JSON.stringify(record) + "\n",
    );
    const asyncQuestions = await readAntigravityAskQuestions(scope, id);
    expect(asyncQuestions?.latestDone?.scope).toBe("all");
    bosses.observe({
      type: "session-updated",
      sessionId: "worker",
      projectId: project,
      asyncQuestions,
      timestamp: "",
    });
    await quiet(4999);
    expect(boss.state.type).toBe("idle");
    await quiet(1);
    expect(boss.state.type).toBe("in-turn");
    expect(splitProjectBossNote(await read()).note).toMatch(
      new RegExp(`Task complete just now${told}$`, "m"),
    );
    expect(humanTurns).toBe(0);
    expect(metadata.getMetadata("boss")?.autoResumeDisabled).toBe(true);
  },
);

it("uses provider content before catalog discovery, never the v0 startup fallback", async () => {
  await startBoss();
  const worker = async () => (await bosses.roster()).members[0];
  expect((await worker())?.updatedAt).toBeUndefined();
  workerContentTime = new Date(Date.now() - 60000);
  expect((await worker())?.updatedAt).toBe(workerContentTime.toISOString());
});

it("flushes one real news message before expiry without keeping an empty session warm", async () => {
  await startBoss();
  expiry = Date.now() + 5 * MINUTE;
  workerEndsTurn();
  await bossEndsTurn();
  await quiet(269_999);
  expect(queue.depth).toBe(0);
  await quiet(1);
  expect(queue.depth).toBe(1);
  expect(await read()).toContain("ended a turn");
  expiry = Date.now() + 5 * MINUTE;
  await bossEndsTurn();
  await quiet(31 * MINUTE);
  expect(queue.depth).toBe(0);
});

it("does not queue cache news behind a model change past expiry", async () => {
  await startBoss();
  expiry = Date.now() + 5 * MINUTE;
  workerEndsTurn();
  await bossEndsTurn();
  let release!: () => void;
  applyEffort = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  const changing = boss.setModelAndEffort({
    requestedModel: "opus",
    model: "opus",
    effort: "high",
  });
  await quiet(0);
  expect(boss.configurationHeld).toBe(true);
  await quiet(270_000);
  expect(boss.getDeferredQueueSummary()).toHaveLength(0);
  await quiet(31_000);
  release();
  await changing;
  await quiet(0);
  expect(queue.depth).toBe(0);
  await quiet(25 * MINUTE);
  expect(await read()).toContain("ended a turn");
});

it("keeps the urgent deadline when a warm batch loses admission mid-flight", async () => {
  await startBoss();
  workerEndsTurn();
  await bossEndsTurn();
  expiry = Date.now() + 2 * MINUTE;
  bosses.cacheRefreshed("boss");
  const prime = vi
    .spyOn(boss, "primeSupportedCommandsForMessage")
    .mockImplementationOnce(async () => {
      expiry = Date.now() + 5 * MINUTE;
    });
  await quiet(90_000);
  expect(prime).toHaveBeenCalledOnce();
  expect(queue.depth).toBe(0);
  bosses.observe({
    type: "session-updated",
    sessionId: "worker",
    projectId: project,
    timestamp: "",
    asyncQuestions: {
      questions: [],
      omitted: false,
      latestDone: {
        scope: "all",
        summary: "ready",
        messageId: "finished",
        age: 0,
      },
    },
  });
  await quiet(5_000);
  expect(queue.depth).toBe(1);
  expect(await read()).toContain("Task complete");
});

it("lets the user's queued message bring the news when the turn ends", async () => {
  await startBoss();
  workerEndsTurn();
  await quiet(40 * MINUTE);
  expect(boss.getDeferredQueueSummary()).toEqual([]);
  boss.deferMessage({
    text: "what is new?",
    tempId: "from-user",
    metadata: { deliveryIntent: "deferred" },
  });
  await bossEndsTurn();
  const { note, text } = splitProjectBossNote(await read());
  expect(text).toBe("what is new?");
  expect(note).toContain("ended a turn");
  await bossEndsTurn();
  await quiet(60 * MINUTE);
  expect(boss.state.type).toBe("idle");
});

it("sends its own message to a boss at rest, which is no word from the user", async () => {
  await startBoss();
  workerEndsTurn();
  await quiet(40 * MINUTE);
  await bossEndsTurn();
  expect(boss.state.type).toBe("idle");
  await quiet(1_000);
  expect(await read()).toContain("ended a turn");
  expect(humanTurns).toBe(0);
  expect(steered).toEqual([]);
});

it("stays out of a turn that starts while it is let in", async () => {
  await startBoss();
  await bossEndsTurn();
  workerEndsTurn();
  const prime = boss.primeSupportedCommandsForMessage.bind(boss);
  vi.spyOn(boss, "primeSupportedCommandsForMessage").mockImplementationOnce(
    async (message) => {
      queueMicrotask(() =>
        boss.queueMessage({
          text: "exact",
          metadata: { apiSubmissionId: "receipt" },
        }),
      );
      return prime(message);
    },
  );
  await quiet(30 * MINUTE);
  expect(boss.state.type).toBe("in-turn");
  expect(boss.getDeferredQueueSummary()).toEqual([]);
  expect(steered).toEqual([]);
});

it("resumes a stopped boss only while its news is still wanted", async () => {
  await startBoss();
  await bossEndsTurn();
  running = false;
  const asked: Array<() => void> = [];
  resume = async (_message, authorize) => {
    asked.push(authorize);
    return new Promise(() => {});
  };
  workerEndsTurn();
  await quiet(30 * MINUTE);
  expect(asked).toHaveLength(1);
  expect(asked[0]).not.toThrow();
  enabled = false;
  expect(asked[0]).toThrow("No longer wanted");
});

it("tells of additions again when their note is lost unread", async () => {
  await startBoss();
  await bossEndsTurn();
  const sent: string[] = [];
  boss.subscribe((event) => {
    if (event.type === "message" && event.message.tempId)
      sent.push(String(event.message.tempId));
  });
  await bosses.addMember("another", project);
  await quiet(20_000);
  expect(sent).toHaveLength(1);
  expect(await boss.cancelUnconfirmedSteerMessage(sent[0]!)).toBe(true);
  await bossEndsTurn();
  await quiet(10 * MINUTE);
  expect(sent).toHaveLength(2);
  expect(await read()).toContain("session another");
});

it("counts a read of a session only when the boss gets an answer", async () => {
  await startBoss();
  let fail = true;
  const core = new CoreApi("test", {
    projects: async () => ({ items: [] }),
    sessions: async () => ({
      items: [
        {
          id: "worker",
          projectId: project,
          provider: "claude",
          title: null,
          updatedAt: "2026-12-25T00:00:00.000Z",
          state: "idle",
        },
      ],
    }),
    providers: async () => [],
    sessionRead: (caller, session) => bosses.looked(caller, session),
    followConversation: async () => {
      if (fail)
        throw new CoreApiError("conversation_unavailable", "Not now", 503);
      return { messages: [] } as never;
    },
  });
  const follow = () =>
    core.read("followConversation", SUPERUSER, {
      sessionId: "worker",
      launch: { id: "boss", launchId: "launch", management: true },
    });
  const owed = () => metadata.getMetadata("boss")?.projectBossPending?.reports;
  workerEndsTurn();
  await expect(follow()).rejects.toMatchObject({ status: 503 });
  expect(owed()).toHaveLength(1);
  fail = false;
  await follow();
  expect(owed()).toBeUndefined();

  // Nor does one that says only that nothing changed.
  const state = (after?: string) =>
    core.read("followSession", SUPERUSER, {
      sessionId: "worker",
      query: { waitMs: "0", ...(after && { after }) },
      launch: { id: "boss", launchId: "launch", management: true },
    }) as Promise<{ cursor: string; changed: boolean }>;
  const { cursor } = await state();
  workerEndsTurn();
  expect(await state(cursor)).toMatchObject({ changed: false });
  expect(owed()).toHaveLength(1);
  await state();
  expect(owed()).toBeUndefined();
});
