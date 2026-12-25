import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitProjectBossNote, toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SUPERUSER } from "../../src/auth/principal.js";
import { CoreApiError } from "../../src/core-api/errors.js";
import { CoreApi } from "../../src/core-api/service.js";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import type { SDKMessage, UserMessage } from "../../src/sdk/types.js";
import type { ProjectBossService } from "../../src/services/ProjectBossService.js";
import { createProjectBossService } from "../../src/services/project-boss-runtime.js";
import { queueProcessMessage } from "../../src/supervisor/queue-process-message.js";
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
let bosses: ProjectBossService;
let boss: Process;
let queue: MessageQueue;
let provider: ReturnType<typeof createControllableIterator>;
let steered: UserMessage[];
/** Whether the server has the boss's process, and what a resume does. */
let running: boolean;
let resume: (message: UserMessage) => Promise<unknown>;
let humanTurns: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "project-boss-process-"));
  metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  steered = [];
  running = true;
  humanTurns = 0;
  provider = createControllableIterator();
  queue = new MessageQueue();
  boss = new Process(provider.iterator, {
    projectPath: "/work/app",
    projectId: project,
    sessionId: "boss",
    provider: "claude",
    queue,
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
      getSetting: () => ({ enabled: true }),
      onSettingsChanged: () => {},
    } as never,
    supervisor: () =>
      ({
        getProcessForSession: (id: string) =>
          running && id === "boss" ? boss : undefined,
        resumeSession: (_id: string, _path: string, message: UserMessage) =>
          resume(message),
      }) as never,
    core: () =>
      ({
        read: async () => ({ provider: "claude", projectId: project }),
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
});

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

it("lets the user's queued message bring the news when the turn ends", async () => {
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
  workerEndsTurn();
  await quiet(40 * MINUTE);
  await bossEndsTurn();
  expect(boss.state.type).toBe("idle");
  await quiet(1_000);
  expect(await read()).toContain("ended a turn");
  expect(humanTurns).toBe(0);
  expect(steered).toEqual([]);
});

it("stays out of a turn the user started while it was resuming the boss", async () => {
  await bossEndsTurn();
  running = false;
  let release!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  const results: unknown[] = [];
  resume = async (message) => {
    await held;
    const result = await queueProcessMessage(boss, message, metadata);
    results.push(result);
    if (!result.success) throw new Error(result.error);
    return boss;
  };
  workerEndsTurn();
  await quiet(30 * MINUTE);
  running = true;
  boss.queueMessage({ text: "go on" });
  expect(await read()).toContain("ended a turn");
  release();
  await quiet(0);
  expect(results).toEqual([
    { success: false, error: "The session is working" },
  ]);
  expect(steered).toEqual([]);
});

it("counts a read of a session only when the boss gets an answer", async () => {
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
      launch: { id: "boss", launchId: "launch", management: false },
    });
  const owed = () => metadata.getMetadata("boss")?.projectBossPending?.reports;
  workerEndsTurn();
  await expect(follow()).rejects.toMatchObject({ status: 503 });
  expect(owed()).toHaveLength(1);
  fail = false;
  await follow();
  expect(owed()).toBeUndefined();
});
