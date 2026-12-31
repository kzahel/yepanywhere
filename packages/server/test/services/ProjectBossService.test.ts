import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type InputRequest,
  type ProjectBossSettings,
  splitProjectBossNote,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GrokSessionReader } from "../../src/sessions/grok-reader.js";
import { SupervisorEventPublisher } from "../../src/supervisor/SupervisorEventPublisher.js";
import type { Process } from "../../src/supervisor/Process.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import {
  type AgentApiReach,
  bossApiInstructions,
  yaV0Command,
} from "../../src/agent-api/command-instructions.js";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import type { UserMessage } from "../../src/sdk/types.js";
import { disableSessionAutoResume } from "../../src/supervisor/session-boundary-stop.js";
import {
  JOINED_QUIET_MS,
  ProjectBossService,
} from "../../src/services/ProjectBossService.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";

const project = toUrlProjectId("/work/app");
const other = toUrlProjectId("/work/lib");

let dir: string;
let metadata: SessionMetadataService;
let settings: ProjectBossSettings;
let created: Record<string, string[]>;
let delivered: Array<{
  sessionId: string;
  message: UserMessage;
  wanted: () => boolean;
}>;
let cancelled: string[];
/** Sessions at work, and messages still in YA's queue. */
let busy: Set<string>;
let queued: Set<string>;
let reach: AgentApiReach;
let bosses: ProjectBossService;
let requests: Record<string, InputRequest>;
let cacheExpiry: number | undefined;
let bossState: string | undefined;

const projectOf = (sessionId: string) =>
  sessionId.startsWith("lib-") ? other : project;

const refreshed: string[] = [];

function connect(): ProjectBossService {
  return new ProjectBossService({
    metadata,
    settings: () => settings,
    projectName: (id) => (id === project ? "App" : "Lib"),
    createdSessions: (id) => created[id] ?? [],
    describe: async (id) =>
      id === "missing"
        ? undefined
        : {
            projectId: projectOf(id),
            provider: "claude",
            updatedAt: "2026-12-25T10:00:00Z",
            title: metadata.getMetadata(id)?.customTitle ?? `T-${id}`,
            transcript: `/native/${id}.jsonl`,
            conversation: `/data/${id}.md`,
          },
    refreshConversations: (ids) => refreshed.push(...ids),
    liveState: (id) =>
      id === "live" ? "working" : id === "boss" ? bossState : undefined,
    promptCacheExpiresAt: () => cacheExpiry,
    pendingRequest: (id) => requests[id],
    busy: (id) => busy.has(id),
    queued: (_sessionId, tempId) => queued.has(tempId),
    deliver: async (sessionId, message, wanted) => {
      delivered.push({ sessionId, message, wanted });
      return { accepted: true };
    },
    cancel: (_sessionId, tempId) => {
      cancelled.push(tempId);
    },
  });
}

/** What the session's provider reads. */
function send(
  sessionId: string,
  text: string,
  extra: Partial<UserMessage> = {},
) {
  const message = prepare(sessionId, text, extra);
  if (message.heldNote)
    bosses.noteSettled(sessionId, message.heldNote.id, true);
  return message.text;
}

function prepare(
  sessionId: string,
  text: string,
  extra: Partial<UserMessage> = {},
) {
  return bosses.prepareInput(
    sessionId,
    projectOf(sessionId),
    { text, ...extra },
    [],
    () => reach,
  );
}

const lose = (sessionId: string, { heldNote }: UserMessage) =>
  bosses.noteSettled(sessionId, heldNote!.id, false);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "project-boss-"));
  metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  settings = { enabled: true };
  created = {};
  requests = {};
  cacheExpiry = undefined;
  bossState = undefined;
  delivered = [];
  cancelled = [];
  busy = new Set();
  queued = new Set();
  reach = "commands";
  bosses = connect();
});

afterEach(async () => {
  vi.useRealTimers();
  closeTestDiscoveryDatabases();
  await rm(dir, { recursive: true, force: true });
});

it("sends the boss prompt and roster once, with the boss's first message", async () => {
  await bosses.addMember("live", project);
  await bosses.addMember("lib-1", project);
  await bosses.makeBoss("boss");
  expect(delivered.map(({ sessionId }) => sessionId)).toEqual(["boss"]);

  const first = splitProjectBossNote(send("boss", "What is running?"));
  expect(first.text).toBe("What is running?");
  expect(first.note).toContain("boss session for the project App (/work/app, ");
  expect(first.note).toContain("- T-live (session live, claude, working)");
  expect(first.note).toContain(
    "- T-lib-1 (session lib-1, claude, not running)",
  );
  expect(send("boss", "And now?")).toBe("And now?");
});

it("tells the boss who joined or left with the user's next message", async () => {
  await bosses.makeBoss("boss");
  send("boss", "hello");
  await bosses.addMember("a", project);
  await bosses.addMember("b", project);
  // Added and taken off again before the boss heard of it: nothing to say.
  await bosses.end("b");
  expect(delivered).toHaveLength(1);
  const joined = splitProjectBossNote(send("boss", "next")).note;
  expect(joined).toContain("session a");
  expect(joined).not.toContain("session b");

  await bosses.end("a");
  const left = splitProjectBossNote(send("boss", "next")).note;
  expect(left).toContain("took these sessions out");
  expect(left).toContain("session a");
  expect((await bosses.roster()).members).toEqual([]);
});

const quiet = (ms = JOINED_QUIET_MS) => vi.advanceTimersByTimeAsync(ms);
const untold = async () =>
  (await bosses.roster()).members.flatMap(({ sessionId, pending }) =>
    pending ? [sessionId] : [],
  );
async function tellableBoss() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await bosses.makeBoss("boss");
  send("boss", "hello");
  delivered = [];
}

it("tells the boss of several additions in one message of its own", async () => {
  await tellableBoss();
  await bosses.addMember("a", project);
  await quiet(JOINED_QUIET_MS - 1);
  await bosses.addMember("b", project);
  await quiet(JOINED_QUIET_MS - 1);
  expect(delivered).toEqual([]);
  expect(await untold()).toEqual(["a", "b"]);
  await quiet(1);
  expect(delivered.map(({ sessionId }) => sessionId)).toEqual(["boss"]);
  const { message, wanted } = delivered[0]!;
  expect(wanted()).toBe(true);

  // Added while that message waits for the turn to end: it starts over.
  await bosses.addMember("c", project);
  expect(cancelled).toEqual([message.tempId]);
  expect(wanted()).toBe(false);
  await quiet();
  const second = delivered[1]!.message;
  const read = prepare("boss", second.text, second);
  for (const id of ["a", "b", "c"])
    expect(read.text).toContain(`session ${id}`);
  expect(await untold()).toEqual(["a", "b", "c"]);
  bosses.noteSettled("boss", read.heldNote!.id, true);
  expect(await untold()).toEqual([]);
  await quiet();
  expect(delivered).toHaveLength(2);
});

it("tells the boss itself of additions a stopped server lost unread", async () => {
  await tellableBoss();
  await bosses.addMember("a", project);
  prepare("boss", "never read");
  bosses = connect();
  expect(await untold()).toEqual(["a"]);
  await quiet();
  expect(delivered).toHaveLength(1);
  expect(send("boss", delivered[0]!.message.text)).toContain("session a");
});

it("sends no message of its own once there is nothing left to tell", async () => {
  await tellableBoss();
  await bosses.addMember("a", project);
  expect(send("boss", "next")).toContain("session a");
  await bosses.addMember("b", project);
  await bosses.end("b");
  await bosses.end("a");
  await quiet();
  expect(delivered).toEqual([]);

  // The user writes while it waits in the queue.
  await bosses.addMember("c", project);
  await quiet();
  expect(send("boss", "next")).toContain("session c");
  await quiet();
  expect(cancelled).toEqual([delivered[0]!.message.tempId]);

  await bosses.addMember("d", project);
  await bosses.end("boss");
  await quiet();
  expect(delivered).toHaveLength(1);
});

it("keeps session activity for workers outside the client's session list", async () => {
  await tellableBoss();
  await bosses.addMember("a", project);
  const updated = async () => (await bosses.roster()).members[0]?.updatedAt;
  expect(await updated()).toBe("2026-12-25T10:00:00Z");
  for (const hour of [12, 11]) {
    bosses.observe({
      type: "session-updated",
      sessionId: "a",
      projectId: project,
      updatedAt: `2026-12-25T${hour}:00:00Z`,
      timestamp: "2026-12-25T13:00:00Z",
    });
  }
  expect(await updated()).toBe("2026-12-25T12:00:00Z");
});

it("restores a stopped worker's native title when its override is cleared", async () => {
  await tellableBoss();
  await metadata.updateMetadata("a", { title: "Named before adoption" });
  await bosses.addMember("a", project);
  const member = async () => (await bosses.roster()).members[0];
  expect(await member()).toMatchObject({
    title: "Named before adoption",
    hasTitleOverride: true,
  });
  await metadata.updateMetadata("a", { title: "" });
  bosses.observe({
    type: "session-metadata-changed",
    sessionId: "a",
    title: "",
    timestamp: "",
  });
  expect((await member())?.title).toBe("T-a");
  expect((await member())?.hasTitleOverride).toBeUndefined();
  bosses.observe({
    type: "session-updated",
    sessionId: "a",
    projectId: project,
    title: "Native update",
    timestamp: "",
  });
  expect((await member())?.title).toBe("Native update");
});

it("lets a boss put a session under itself, with nothing to tell it", async () => {
  await tellableBoss();
  await bosses.setByBoss("boss", "a", true);
  expect((await bosses.roster()).members).toEqual([
    expect.objectContaining({ sessionId: "a", projectId: project }),
  ]);
  expect(await untold()).toEqual([]);
  await bosses.setByBoss("boss", "a", false);
  expect((await bosses.roster()).members).toEqual([]);
  await quiet();
  expect(delivered).toEqual([]);
  expect(send("boss", "next")).toBe("next");

  await expect(bosses.setByBoss("a", "b", true)).rejects.toMatchObject({
    status: 403,
  });
  await bosses.makeBoss("lib-boss");
  await bosses.addMember("c", other);
  for (const id of ["lib-boss", "c"])
    await expect(bosses.setByBoss("boss", id, true)).rejects.toMatchObject({
      status: 409,
    });
  // Another boss's session is not this one's to let go.
  await bosses.setByBoss("boss", "c", false);
  expect((await bosses.roster()).members.map((m) => m.sessionId)).toEqual([
    "c",
  ]);
});

it("tells of a session added behind an unread note once that is read", async () => {
  await tellableBoss();
  await bosses.addMember("a", project);
  const unread = prepare("boss", "next");
  await bosses.addMember("b", project);
  await quiet();
  expect(delivered).toEqual([]);
  bosses.noteSettled("boss", unread.heldNote!.id, true);
  expect(await untold()).toEqual(["b"]);
  await quiet();
  expect(delivered).toHaveLength(1);
});

it("tells the boss after a restart, when the roster is next read", async () => {
  await tellableBoss();
  await bosses.addMember("a", project);
  vi.clearAllTimers();
  bosses = connect();
  await quiet();
  expect(delivered).toEqual([]);
  await bosses.roster();
  await quiet();
  expect(delivered).toHaveLength(1);
});

it("counts every session as pending until a new boss reads its start", async () => {
  await bosses.addMember("a", project);
  expect(await untold()).toEqual([]);
  await bosses.makeBoss("boss");
  expect(await untold()).toEqual(["a"]);
  send("boss", "hello");
  expect(await untold()).toEqual([]);
});

it("says where each session is saved, how it began and where else it runs", async () => {
  await metadata.setInitialPrompt(
    "lib-a",
    `Port the parser\n${"x".repeat(400)}`,
  );
  await bosses.addMember("lib-a", project);
  await bosses.makeBoss("boss");
  refreshed.length = 0;
  const { note } = splitProjectBossNote(send("boss", "go"));
  expect(refreshed).toEqual(["lib-a"]);
  expect(note).toContain(
    [
      "- T-lib-a (session lib-a, claude, not running)",
      `  first prompt: Port the parser ${"x".repeat(224)}…`,
      "  works in: /work/lib",
      "  conversation: /data/lib-a.md",
      "  transcript: /native/lib-a.jsonl",
    ].join("\n"),
  );
  expect(note).toContain(`projectId ${project}`);
});

it("moves a session between two projects' bosses and tells both", async () => {
  await bosses.makeBoss("boss");
  await bosses.makeBoss("lib-boss");
  send("boss", "hi");
  send("lib-boss", "hi");
  await bosses.addMember("a", project);
  send("boss", "ok");
  await bosses.addMember("a", other);
  expect(send("boss", "ok")).toContain("took these sessions out");
  expect(send("lib-boss", "ok")).toContain("put these sessions under you");
});

it("allows one boss per project, and frees the place when it is archived", async () => {
  await bosses.makeBoss("boss");
  await expect(bosses.makeBoss("second")).rejects.toMatchObject({
    status: 409,
  });
  await expect(bosses.addMember("boss", other)).rejects.toMatchObject({
    status: 409,
  });
  await expect(bosses.makeBoss("missing")).rejects.toMatchObject({
    status: 404,
  });

  await metadata.updateMetadata("boss", { archived: true });
  await bosses.makeBoss("second");
  await metadata.updateMetadata("boss", { archived: false });
  expect((await bosses.roster()).bosses.map((b) => b.sessionId)).toEqual([
    "second",
  ]);
});

it("lists sessions the boss created, until the user takes one off", async () => {
  created = { boss: ["worker", "helper"] };
  await bosses.makeBoss("boss");
  send("boss", "hi");
  await bosses.end("helper");
  expect((await bosses.roster()).members.map((m) => m.sessionId)).toEqual([
    "worker",
  ]);

  // The roster is the project's: ending the boss leaves it for the next one.
  await bosses.end("boss");
  expect(await bosses.roster()).toMatchObject({
    bosses: [],
    members: [{ sessionId: "worker", projectId: project }],
  });
  expect(send("boss", "hi")).toContain("no longer the boss session");
  expect(send("boss", "hi")).toBe("hi");
});

it("keeps a worker created in another project under its original boss", async () => {
  await bosses.makeBoss("boss");
  created = { boss: ["lib-worker"] };
  await bosses.recordCreated();
  expect(await bosses.roster()).toMatchObject({
    bosses: [{ sessionId: "boss", projectId: project }],
    members: [
      { sessionId: "lib-worker", projectId: project, sessionProjectId: other },
    ],
  });
});

it("records what a boss creates as members, saying nothing to it", async () => {
  await bosses.makeBoss("boss");
  send("boss", "hi");
  created = { boss: ["worker"], other: ["unrelated"] };
  settings = { enabled: false };
  await bosses.recordCreated();
  expect(metadata.getMetadata("worker")?.projectBoss).toBeUndefined();
  settings = { enabled: true };
  await bosses.recordCreated();
  expect(metadata.getMetadata("worker")?.projectBoss).toEqual({
    role: "member",
    projectId: project,
  });
  expect(metadata.getMetadata("unrelated")?.projectBoss).toBeUndefined();
  expect(send("boss", "hi")).toBe("hi");
  // Taken off, it is not recorded again.
  await bosses.end("worker");
  await bosses.recordCreated();
  expect((await bosses.roster()).members).toEqual([]);
});

it("turns a typed /boss into a boss session, for the superuser only", async () => {
  expect(send("a", "/boss tidy up", { metadata: { sentByUser: "x" } })).toBe(
    "/boss tidy up",
  );
  expect(
    send("a", "/boss go", { metadata: { origin: "agent" as never } }),
  ).toBe("/boss go");
  const started = splitProjectBossNote(send("a", "/boss tidy up"));
  expect(started.text).toBe("tidy up");
  expect(started.note).toContain("You are the boss session");
  // The project has its boss now, so this is ordinary text elsewhere.
  expect(send("b", "/boss me too")).toBe("/boss me too");
  // Repeating it in the boss sends the instructions again.
  expect(send("a", "/boss")).toContain("You are the boss session");
});

it("holds what is owed for a message that can carry it", async () => {
  await bosses.makeBoss("boss");
  expect(send("boss", "/compact")).toBe("/compact");
  expect(send("boss", "x", { metadata: { hidden: true } })).toBe("x");
  expect(send("boss", "x", { metadata: { apiSubmissionId: "s" } })).toBe("x");
  expect(send("boss", "x", { automaticSource: "wake" })).toBe("x");
  expect(send("boss", "now")).toContain("You are the boss session");
});

it("sends the prompt again after compaction, and keeps what is owed over a restart", async () => {
  await bosses.makeBoss("boss");
  send("boss", "hi");
  bosses.compacted("boss");
  bosses.compacted("a");
  await metadata.updateMetadata("a", { title: "flush" });
  closeTestDiscoveryDatabases();
  metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  bosses = connect();
  expect(send("a", "hi")).toBe("hi");
  expect(send("boss", "hi")).toContain("You are the boss session");
});

it("uses an edited prompt and still names the sessions", async () => {
  settings = {
    enabled: true,
    prompts: { joined: "New for {{project}}, costs $& each." },
  };
  await bosses.makeBoss("boss");
  send("boss", "hi");
  await bosses.addMember("a", project);
  const { note } = splitProjectBossNote(send("boss", "hi"));
  expect(note).toContain(
    `New for App (/work/app, projectId ${project}), costs $& each.`,
  );
  expect(note).toContain("session a");
});

it("lists the sessions under a boss, whatever project they run in", async () => {
  await bosses.makeBoss("boss");
  await bosses.addMember("a", project);
  await bosses.addMember("lib-x", project);
  expect(new Set(bosses.sessionsUnder("boss"))).toEqual(
    new Set(["a", "lib-x"]),
  );
  expect(() => bosses.sessionsUnder("a")).toThrow(/Only a project's boss/);
});

it("tells a boss only what works for its session", async () => {
  await bosses.makeBoss("boss");
  const works = send("boss", "go");
  expect(works).toContain(`stands for \`${yaV0Command()}\``);
  expect(works).toContain(`ya-v0 new --project ${project}`);
  expect(works).toContain(
    "another repo, use its `--project` ID from `ya-v0 projects`",
  );
  expect(works).not.toMatch(/\{\{|AGENT_YA|\/v0\//);
  expect(works).toContain("follow-up with `User representative: `");
  expect(works).toContain("after any /new-task header");
  expect(works).toContain("Omit it for follow-ups and minor tweaks");
  expect(works).toContain("ya-v0 title ID");
  expect(works).toContain("Where `hasCustomTitle` is true");
  expect(works).toContain("Start new work only if the user already asked");
  expect(works).toContain("informal questions, conditional offers");
  expect(works).toContain("write nothing (judgment call");

  settings = { enabled: true, messagePrefix: "For Jo:" };
  bosses.compacted("boss");
  expect(send("boss", "go")).toContain("follow-up with `For Jo: `");
  settings = { enabled: true, messagePrefix: "" };
  bosses.compacted("boss");
  expect(send("boss", "go")).not.toContain("Start the text of every");
  settings = { enabled: true, promptAddition: "Lead {{project}} in haiku.\n" };
  bosses.compacted("boss");
  const added = splitProjectBossNote(send("boss", "go")).note;
  expect(added).toMatch(/The user adds:\nLead (?!\{).* in haiku\.$/);

  reach = "permission-mode";
  bosses.compacted("boss");
  const cannot = send("boss", "go");
  expect(cannot).toContain("set this session to Bypass permissions");
  expect(cannot).not.toContain("ya-v0");

  reach = "read-only";
  settings = { enabled: true, prompts: { start: "Lead {{project}}." } };
  bosses.compacted("boss");
  const edited = send("boss", "go");
  expect(edited).toContain("ya-v0 scope ID");
  expect(edited).not.toContain("ya-v0 new");
  expect(edited).not.toContain("ya-v0 title");
});

it("writes a command that Windows shells read", () => {
  const command = yaV0Command(
    "win32",
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\ya\\ya-v0.mjs",
  );
  expect(command).toBe('"C:/Program Files/nodejs/node.exe" "C:/ya/ya-v0.mjs"');
  expect(
    bossApiInstructions("commands", project, {}, "win32", command),
  ).toContain("In PowerShell put `& ` in front");
});

it("tells an Antigravity boss how to get past its command sandbox", async () => {
  await bosses.makeBoss("boss");
  expect(send("boss", "go")).not.toContain("BypassSandbox");
  await metadata.setProvider("boss", "antigravity");
  const told = send("boss", "go on");
  expect(told).toContain("has changed. This replaces");
  expect(told).toContain("BypassSandbox");
});

it("does nothing while turned off", async () => {
  await bosses.makeBoss("boss");
  settings = { enabled: false };
  expect(send("boss", "hi")).toBe("hi");
  expect(send("b", "/boss")).toBe("/boss");
  expect(await bosses.roster()).toMatchObject({
    enabled: false,
    bosses: [],
    members: [],
  });
  await expect(bosses.makeBoss("b")).rejects.toMatchObject({ status: 403 });
});

it("owes a note again when the message that carried it is never read", async () => {
  await bosses.makeBoss("boss");
  lose("boss", prepare("boss", "never mind"));
  expect(send("boss", "hello")).toContain("You are the boss session");

  await bosses.addMember("a", project);
  await bosses.addMember("b", project);
  const unread = prepare("boss", "never mind");
  await bosses.end("b");
  await bosses.addMember("c", project);
  // Later news waits its turn behind the note not yet read.
  expect(send("boss", "and this")).toBe("and this");
  lose("boss", unread);
  const { note } = splitProjectBossNote(send("boss", "hello"));
  expect(note).toContain("session a");
  expect(note).toContain("session c");
  // It never heard that b joined, so its leaving is not news either.
  expect(note).not.toContain("session b");
  expect(send("boss", "hello")).toBe("hello");
});

it("owes an unread note again after the server restarts", async () => {
  await bosses.makeBoss("boss");
  const unread = prepare("boss", "hello");
  bosses = connect();
  // Moved to a new process, the message gets one note, not two.
  const again = prepare("boss", unread.text, { heldNote: unread.heldNote });
  expect(again.text.match(/<ya-boss>/g)).toHaveLength(1);
  expect(splitProjectBossNote(again.text).text).toBe("hello");
  bosses.noteSettled("boss", again.heldNote!.id, true);
  expect(send("boss", "next")).toBe("next");
});

it("keeps a note on a message an interrupt sends again", async () => {
  await bosses.makeBoss("boss");
  const unread = prepare("boss", "hello");
  expect(prepare("boss", unread.text, { heldNote: unread.heldNote })).toEqual(
    unread,
  );
});

it("takes only its own note out of a message it moves or turned off", async () => {
  await bosses.makeBoss("boss");
  const typed = "\n\n<ya-boss>\nmine\n</ya-boss>\n\nkeep";
  const unread = prepare("boss", typed);
  const joined = `<ya-boss>\nmine too\n</ya-boss>\n--------\n${unread.text}`;
  settings = { enabled: false };
  const { heldNote } = unread;
  expect(prepare("boss", joined, { heldNote })).toEqual({
    text: `<ya-boss>\nmine too\n</ya-boss>\n--------\n${typed}`,
  });
  settings = { enabled: true };
  // What it took out is owed again.
  expect(send("boss", "hello")).toContain("boss session for the project");
});

it("starts a boss once, and takes back a start it has not read", async () => {
  await Promise.all([bosses.makeBoss("boss"), bosses.makeBoss("boss")]);
  expect(delivered).toHaveLength(1);
  const start = prepare("boss", delivered[0]!.message.text);
  await bosses.end("boss");
  expect(cancelled).toEqual([delivered[0]!.message.tempId]);
  expect(delivered[0]!.wanted()).toBe(false);
  lose("boss", start);
  expect(send("boss", "hello")).toBe("hello");
});

it("says only that it is over, once stopped", async () => {
  await bosses.makeBoss("boss");
  send("boss", "hi");
  await bosses.addMember("a", project);
  const joined = prepare("boss", "never mind");
  await bosses.end("boss");
  lose("boss", joined);
  const { note } = splitProjectBossNote(send("boss", "hi"));
  expect(note).toContain("no longer the boss session");
  expect(note).not.toContain("session a");

  // Asked again with /boss, a boss was already told, so stopping is news.
  send("again", "/boss");
  lose("again", prepare("again", "/boss"));
  await bosses.end("again");
  expect(send("again", "hi")).toContain("no longer the boss session");
});

it("tells only the last of two bosses asked for the same session", async () => {
  const third = toUrlProjectId("/work/third");
  await bosses.makeBoss("boss");
  await bosses.makeBoss("lib-boss");
  await bosses.addMember("a", third);
  send("boss", "hi");
  send("lib-boss", "hi");
  await Promise.all([
    bosses.addMember("a", project),
    bosses.addMember("a", other),
  ]);
  expect(send("boss", "ok")).toBe("ok");
  expect(send("lib-boss", "ok")).toContain("session a");
});

it("keeps an archived boss's created sessions for the next boss", async () => {
  created = { boss: ["worker", "second"] };
  await bosses.makeBoss("boss");
  await metadata.updateMetadata("boss", { archived: true });
  await expect(bosses.makeBoss("boss")).rejects.toMatchObject({ status: 409 });
  await bosses.makeBoss("second");
  expect((await bosses.roster()).members.map((m) => m.sessionId)).toEqual([
    "worker",
  ]);
  expect(send("second", "hi")).toContain("session worker");
});

it("counts an archived boss's sessions while they or it are archived", async () => {
  created = { boss: ["worker", "other"] };
  await bosses.makeBoss("boss");
  await metadata.updateMetadata("boss", { archived: true });
  await bosses.end("other");
  await metadata.updateMetadata("worker", { archived: true });
  await bosses.makeBoss("second");
  await metadata.updateMetadata("worker", { archived: false });
  expect((await bosses.roster()).members.map((m) => m.sessionId)).toEqual([
    "worker",
  ]);
});

it("still says it is over when stopped after a compaction", async () => {
  await bosses.makeBoss("boss");
  send("boss", "hi");
  bosses.compacted("boss");
  await bosses.end("boss");
  expect(send("boss", "hi")).toContain("no longer the boss session");
});

it("refuses a change that was still being checked when it was turned off", async () => {
  await bosses.makeBoss("boss");
  await bosses.addMember("a", project);
  const late = bosses.addMember("b", project);
  settings = { enabled: false };
  await expect(late).rejects.toMatchObject({ status: 403 });
  await expect(bosses.end("a")).rejects.toMatchObject({ status: 403 });
  expect(metadata.getMetadata("a")?.projectBoss).toBeDefined();
});

const MINUTE = 60_000;
/** A session of the server reports its activity. */
function activity(
  sessionId: string,
  state: "in-turn" | "waiting-input" | "idle",
) {
  bosses.observe({
    type: "process-state-changed",
    sessionId,
    projectId: projectOf(sessionId),
    activity: state,
    timestamp: "",
  });
}
function turn(sessionId: string) {
  activity(sessionId, "in-turn");
  activity(sessionId, "idle");
}
function ask(sessionId: string, command: string) {
  requests[sessionId] = {
    id: `${sessionId}-${command}`,
    sessionId,
    type: "tool-approval",
    prompt: "Allow?",
    toolName: "Bash",
    toolInput: { command },
    timestamp: "",
  };
  activity(sessionId, "waiting-input");
}
/** A boss that knows of sessions a and b, with the clock faked. */
async function bossOfTwo() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await bosses.addMember("a", project);
  await bosses.addMember("b", project);
  await bosses.makeBoss("boss");
  send("boss", "hello");
  delivered = [];
}
const readWake = (index = 0) => {
  const { message } = delivered[index]!;
  return splitProjectBossNote(send("boss", message.text, message));
};

it("keeps a restored archive out of Done until explicitly stopped", async () => {
  await bossOfTwo();
  await metadata.recordSyntheticDone(
    "a",
    {
      uuid: "archive",
      id: "archive",
      type: "user",
      message: { role: "user", content: "/archive" },
      isSynthetic: true,
      yaSyntheticSource: "done",
      timestamp: new Date().toISOString(),
      content: "/archive",
    },
    { archived: true },
  );
  await metadata.updateMetadata("a", { archived: false });
  const worker = async () =>
    (await bosses.roster()).members.find((row) => row.sessionId === "a");
  expect(await worker()).toBeDefined();
  expect((await worker())?.done).toBeUndefined();
  expect(send("boss", "next")).toBe("next");
  await disableSessionAutoResume({ sessionMetadataService: metadata }, "a");
  expect((await worker())?.done).toBe(true);
  expect(send("boss", "next")).toContain("Session marked Done");
});

it("reports explicit Terminate and /done independently of process and turn endings", async () => {
  await bossOfTwo();
  const doneIds = async () =>
    (await bosses.roster()).members
      .filter((row) => row.done)
      .map((row) => row.sessionId);
  turn("a");
  bosses.observe({
    type: "process-terminated",
    sessionId: "a",
    projectId: project,
    processId: "p-a",
    provider: "claude",
    reason: "idle timeout",
    timestamp: "",
  });
  expect(await doneIds()).toEqual([]);
  await disableSessionAutoResume({ sessionMetadataService: metadata }, "a");
  await metadata.recordSyntheticDone("b", {
    uuid: "done",
    id: "done",
    type: "user",
    message: { role: "user", content: "/done" },
    isSynthetic: true,
    yaSyntheticSource: "done",
    timestamp: new Date().toISOString(),
    content: "/done",
  });
  expect(await doneIds()).toEqual(["a", "b"]);
  bosses.dispose();
  bosses = connect();
  const note = splitProjectBossNote(send("boss", "next")).note;
  expect(note?.match(/Session marked Done/g)).toHaveLength(2);
  expect(note).toContain("Stop polling");
  await metadata.updateMetadata("a", { automationPausedUntilUserTurn: false });
  activity("a", "in-turn");
  expect(await doneIds()).toEqual(["b"]);
  expect(metadata.getMetadata("a")?.autoResumeDisabled).toBe(true);
  expect(send("boss", "next")).toContain("Reopened by a new prompt");
  expect(send("boss", "again")).toBe("again");
});

it("flushes pending news once before expiry, rechecking a cache refresh", async () => {
  await bossOfTwo();
  bossState = "idle";
  cacheExpiry = Date.now() + 5 * MINUTE;
  await disableSessionAutoResume({ sessionMetadataService: metadata }, "a");
  await quiet(269_999);
  cacheExpiry += MINUTE;
  await quiet(60_000);
  expect(delivered).toHaveLength(0);
  await quiet(1);
  expect(readWake().note).toContain("Session marked Done");
  await quiet(35 * MINUTE);
  expect(delivered).toHaveLength(1);
});

it("settles inside the lead window and waits for the ordinary deadline if already cold", async () => {
  await bossOfTwo();
  bossState = "idle";
  cacheExpiry = Date.now() + 20_000;
  turn("a");
  await quiet(4999);
  expect(delivered).toHaveLength(0);
  await quiet(1);
  expect(readWake().note).toContain("ended a turn");
  cacheExpiry = Date.now() + 3000;
  turn("b");
  await quiet(30 * MINUTE - 1);
  expect(delivered).toHaveLength(1);
  await quiet(1);
  expect(readWake(1).note).toContain("T-b");
});

it("skips a shelf when busy, absent, disabled or news was consumed", async () => {
  await bossOfTwo();
  bossState = "idle";
  cacheExpiry = Date.now() + MINUTE;
  turn("a");
  busy.add("boss");
  await quiet(30_000);
  busy.delete("boss");
  bossState = undefined;
  bosses.settingsChanged();
  await quiet(6000);
  bossState = "idle";
  settings.newsAfterMinutes = null;
  bosses.settingsChanged();
  await quiet(6000);
  expect(delivered).toHaveLength(0);
  expect(send("boss", "manual")).toContain("ended a turn");
  settings.newsAfterMinutes = 30;
  bosses.settingsChanged();
  await quiet(31 * MINUTE);
  expect(delivered).toHaveLength(0);
});

it("tells the boss of an ask once the user has had time to answer it", async () => {
  await bossOfTwo();
  activity("a", "in-turn");
  ask("a", "rm -rf build");
  await quiet(4 * MINUTE);
  // Answered in time: nothing to say.
  activity("a", "in-turn");
  ask("b", "git push");
  await quiet(5 * MINUTE - 1);
  expect(delivered).toEqual([]);
  await quiet(1);
  expect(delivered).toHaveLength(1);
  const { note, text } = readWake();
  expect(text).toBe("News of the sessions under you.");
  expect(note).toContain("clearly active there):\n- T-b");
  expect(note).not.toContain("conditional offers");
  expect(note).toContain(
    "- T-b (session b, claude, not running): needs approval for Bash: git push (waiting since 5 min ago)",
  );
  expect(note).not.toContain("session a");
  // Told once, until it asks something else.
  await quiet(60 * MINUTE);
  expect(delivered).toHaveLength(1);
  expect(send("boss", "next")).toBe("next");
  ask("b", "git tag");
  expect(send("boss", "next")).toContain("Bash: git tag");
});

it("takes back its message about an ask that is answered while it waits", async () => {
  await bossOfTwo();
  ask("a", "make");
  await quiet(5 * MINUTE);
  activity("a", "in-turn");
  expect(cancelled).toEqual([delivered[0]!.message.tempId]);
  expect(delivered[0]!.wanted()).toBe(false);
});

it("gathers ended turns in one message, from the oldest on", async () => {
  await bossOfTwo();
  turn("a");
  await quiet(20 * MINUTE);
  activity("b", "in-turn");
  bosses.observe({
    type: "process-terminated",
    sessionId: "b",
    projectId: project,
    processId: "p",
    provider: "claude",
    reason: "out of memory",
    timestamp: "",
  });
  activity("b", "idle");
  // A later turn of the same session does not put the message off.
  turn("a");
  await quiet(10 * MINUTE - 1);
  expect(delivered).toEqual([]);
  await quiet(1);
  const { note } = readWake();
  expect(note).toContain(
    "T-a (session a, claude, not running): ended a turn 10 min ago",
  );
  expect(note).toContain(": failed 10 min ago: out of memory");
  await quiet(120 * MINUTE);
  expect(delivered).toHaveLength(1);
});

it("does not report what the boss has read for itself, or a turn that goes on", async () => {
  await bossOfTwo();
  turn("a");
  bosses.looked("b", "a");
  expect(send("boss", "next")).toContain("ended a turn");
  turn("a");
  bosses.looked("boss", "a");
  turn("b");
  await quiet(1000);
  activity("b", "in-turn");
  expect(send("boss", "next")).toBe("next");
  ask("b", "make");
  bosses.looked("boss", "b");
  await quiet(60 * MINUTE);
  expect(delivered).toEqual([]);
});

it("resumes live questions and news after deliberate continuation, never cold starts a killed boss", async () => {
  await bossOfTwo();
  await disableSessionAutoResume({ sessionMetadataService: metadata }, "boss");
  bossState = "idle";
  ask("a", "make");
  await quiet(6 * MINUTE);
  expect(delivered).toHaveLength(0);
  await metadata.updateMetadata("boss", {
    automationPausedUntilUserTurn: false,
  });
  await quiet(1);
  expect(delivered).toHaveLength(1);
  expect(readWake().note).toContain("Bash: make");
  turn("b");
  await quiet(30 * MINUTE);
  expect(delivered).toHaveLength(2);
  expect(readWake(1).note).toContain("ended a turn");
  turn("b");
  bossState = undefined;
  await quiet(31 * MINUTE);
  expect(delivered).toHaveLength(2);
  expect(send("boss", "next")).toContain("ended a turn");
});

it("waits for the user's message where the user chose never", async () => {
  await bossOfTwo();
  settings = { enabled: true, askAfterMinutes: null, newsAfterMinutes: null };
  ask("a", "make");
  turn("b");
  await bosses.addMember("c", project);
  await bosses.end("c");
  await quiet(24 * 60 * MINUTE);
  expect(delivered).toEqual([]);
  const { note } = splitProjectBossNote(send("boss", "next"));
  expect(note).toContain("Bash: make");
  expect(note).toContain("ended a turn");

  // At once still lets what happens together go together.
  settings = { enabled: true, newsAfterMinutes: 0 };
  turn("a");
  turn("b");
  await quiet(10_000);
  expect(delivered).toHaveLength(1);
});

it("lets an interrupted message rest before it sends another", async () => {
  await bossOfTwo();
  turn("a");
  await quiet(30 * MINUTE);
  const { message } = delivered[0]!;
  lose("boss", prepare("boss", message.text, message));
  await quiet(9 * MINUTE);
  expect(delivered).toHaveLength(1);
  await quiet(MINUTE);
  expect(readWake(1).note).toContain("ended a turn");
});

it("keeps reports over a restart, with the wait they had", async () => {
  await bossOfTwo();
  turn("a");
  await quiet(20 * MINUTE);
  const now = Date.now();
  vi.clearAllTimers();
  vi.setSystemTime(now);
  bosses = connect();
  await bosses.roster();
  await quiet(10 * MINUTE);
  expect(delivered).toHaveLength(1);
  expect(readWake().note).toContain("ended a turn 30 min ago");
});

it("holds its message while the boss works, so the user's goes first", async () => {
  await bossOfTwo();
  busy.add("boss");
  ask("a", "make");
  await quiet(20 * MINUTE);
  expect(delivered).toEqual([]);
  // The user's queued message is read as the turn ends, and brings the news.
  activity("boss", "idle");
  expect(send("boss", "next")).toContain("Bash: make");
  busy.clear();
  await quiet(60 * MINUTE);
  expect(delivered).toEqual([]);

  busy.add("boss");
  ask("b", "make");
  await quiet(20 * MINUTE);
  busy.clear();
  activity("boss", "idle");
  await quiet(1_000);
  expect(readWake().note).toContain("Bash: make");
  expect(delivered[0]!.message.automaticSource).toBe("project-boss");
});

it("sends again when its message is taken out of the queue", async () => {
  await bossOfTwo();
  turn("a");
  await quiet(30 * MINUTE - 1);
  queued.add("any");
  await quiet(1);
  const { tempId } = delivered[0]!.message;
  queued.add(tempId!);
  await quiet(30 * MINUTE);
  expect(delivered).toHaveLength(1);
  queued.clear();
  await quiet(12 * MINUTE);
  expect(delivered).toHaveLength(2);
});

it("goes by the wait of what is still waiting", async () => {
  await bossOfTwo();
  ask("a", "make");
  await quiet(5 * MINUTE);
  turn("b");
  activity("a", "in-turn");
  expect(delivered[0]!.wanted()).toBe(false);
  await quiet(30 * MINUTE - 1);
  expect(delivered).toHaveLength(1);
  settings = { enabled: true, newsAfterMinutes: 60 };
  bosses.settingsChanged();
  await quiet(30 * MINUTE);
  expect(delivered).toHaveLength(1);
  await quiet(1);
  expect(delivered).toHaveLength(2);
});

it("sends nothing for or to an archived session, one marked done, or once stopped", async () => {
  await bossOfTwo();
  const archive = async (sessionId: string, archived: boolean) => {
    await metadata.updateMetadata(sessionId, { archived });
    bosses.observe({
      type: "session-metadata-changed",
      sessionId,
      archived,
      timestamp: "",
    });
  };
  turn("a");
  await archive("a", true);
  await quiet(60 * MINUTE);
  expect(delivered).toEqual([]);
  turn("b");
  await archive("boss", true);
  expect(vi.getTimerCount()).toBe(0);
  await archive("boss", false);
  await metadata.updateMetadata("boss", {
    automationPausedUntilUserTurn: true,
  });
  await quiet(60 * MINUTE);
  expect(delivered).toEqual([]);
  expect(send("boss", "next")).toContain("ended a turn");
  await metadata.updateMetadata("boss", {
    automationPausedUntilUserTurn: false,
  });
  turn("b");
  bosses.dispose();
  turn("b");
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the ending before a turn that goes on, and nothing read or let go", async () => {
  await bossOfTwo();
  turn("a");
  await quiet(10_000);
  activity("a", "in-turn");
  bosses.observe({
    type: "process-terminated",
    sessionId: "a",
    projectId: project,
    processId: "p",
    provider: "claude",
    reason: "out of memory",
    timestamp: "",
  });
  activity("a", "in-turn");
  const { note } = splitProjectBossNote(send("boss", "next"));
  expect(note).toContain("ended a turn");
  expect(note).not.toContain("out of memory");

  turn("b");
  const unread = prepare("boss", "next");
  bosses.looked("boss", "b");
  lose("boss", unread);
  expect(send("boss", "next")).toBe("next");

  // An ending that goes on does not take an earlier one, on its way, with it.
  turn("b");
  const onItsWay = prepare("boss", "next");
  await quiet(10_000);
  turn("b");
  activity("b", "in-turn");
  lose("boss", onItsWay);
  expect(send("boss", "next")).toContain("ended a turn");

  // A stopping server lets go of a session that still works.
  activity("b", "in-turn");
  bosses.dispose();
  activity("b", "idle");
  expect(metadata.getMetadata("boss")?.projectBossPending?.reports).toBe(
    undefined,
  );
});

it("notices a message taken from the queue however much news comes in", async () => {
  await bossOfTwo();
  turn("a");
  await quiet(30 * MINUTE);
  expect(delivered).toHaveLength(1);
  for (let i = 0; i < 30; i++) {
    await quiet(MINUTE / 2);
    turn("b");
  }
  expect(delivered).toHaveLength(2);
});

it("sends a lost removal again after the same rest", async () => {
  await bossOfTwo();
  await bosses.end("a");
  await quiet(30 * MINUTE);
  const { message } = delivered[0]!;
  lose("boss", prepare("boss", message.text, message));
  await quiet(10 * MINUTE);
  expect(readWake(1).note).toContain("session a");
});

it("resumes news after a restart without anybody looking, less what the boss read", async () => {
  await bossOfTwo();
  turn("a");
  turn("b");
  prepare("boss", "lost with the server");
  const now = Date.now();
  vi.clearAllTimers();
  vi.setSystemTime(now);
  bosses = connect();
  bosses.resumeSoon();
  bosses.looked("boss", "a");
  await quiet(31 * MINUTE);
  const { note } = readWake();
  expect(note).toContain("session b");
  expect(note).not.toContain("session a");
});

it("tells the boss once when how it reaches sessions has changed", async () => {
  reach = "launched-before";
  await bosses.makeBoss("boss");
  expect(send("boss", "hello")).toContain("no connection to Yep Anywhere");
  reach = "commands";
  const lost = prepare("boss", "we're back");
  expect(lost.text).toContain("ya-v0 send ID");
  expect(lost.text).toContain("follow-up with `User representative: `");
  expect(lost.text).not.toContain("You are the boss session");
  lose("boss", lost);
  expect(send("boss", "again")).toContain("ya-v0 send ID");
  expect(send("boss", "next")).toBe("next");
  settings = { enabled: true, messagePrefix: "Jo {{project}}:" };
  expect(send("boss", "next")).toContain("follow-up with `Jo {{project}}: `");
});

it("tells a running boss what the user or an update changed in its instructions", async () => {
  await bosses.addMember("a", project);
  await bosses.makeBoss("boss");
  send("boss", "hello");
  const change = (next: Partial<ProjectBossSettings>) => {
    settings = { enabled: true, ...next };
    return splitProjectBossNote(send("boss", "next")).note;
  };
  const added = { promptAddition: "Lead {{project}} in haiku." };
  expect(change(added)).toMatch(
    /This replaces .*:\nLead App \(.*\) in haiku\.$/,
  );
  expect(change(added)).toBeUndefined();
  expect(change({})).toBe(
    "The user withdrew what they had added to your instructions.",
  );

  const edited = change({ ...added, prompts: { start: "Lead {{project}}." } });
  expect(edited).toMatch(/^Your instructions as boss have changed\./);
  expect(edited).toContain("Lead App (");
  expect(edited).toContain("session a");
  expect(edited?.match(/ya-v0 send ID/g)).toHaveLength(1);
  expect(edited?.match(/in haiku/g)).toHaveLength(1);
  // The other prompts are not standing instructions.
  expect(
    change({
      ...added,
      prompts: { start: "Lead {{project}}.", joined: "New: {{sessions}}" },
    }),
  ).toBeUndefined();
});

it("starts a boss again whose start a stopped server lost unread", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await bosses.makeBoss("boss");
  prepare("boss", delivered[0]!.message.text);
  await bosses.addMember("a", project);
  bosses = connect();
  delivered = [];
  expect(await untold()).toEqual(["a"]);
  await quiet();
  expect(delivered).toHaveLength(1);
  const { note, text } = readWake();
  expect(text).toBe("Start as this project's boss session.");
  expect(note).toContain("session a");
});

it("reads a note only where one is put", () => {
  const typed = "An example:\n<ya-boss>\nsample\n</ya-boss>\n\nMore";
  expect(splitProjectBossNote(typed)).toEqual({ text: typed });
  const sent = "(45s ago)\n\n<ya-boss>\nnote\n</ya-boss>\n\nHi";
  expect(splitProjectBossNote(sent)).toEqual({
    note: "note",
    text: "(45s ago)\n\nHi",
  });
  const joined = "One\n\n--------\n\n<ya-boss>\nnote\n</ya-boss>\n\nTwo";
  expect(splitProjectBossNote(joined)).toEqual({
    note: "note",
    text: "One\n\n--------\n\nTwo",
  });
});

it("wakes the boss on blocking [YA-ASK] via askAfterMinutes and reports async asks in news", async () => {
  await bossOfTwo();
  // Async ask alone does not trigger the fast 5-minute askAfterMinutes wake.
  bosses.observe({
    type: "session-updated",
    sessionId: "a",
    projectId: project,
    asyncQuestions: {
      questions: [
        {
          messageId: "m-async",
          index: 0,
          title: "Include metrics.json?",
          mode: "async",
          age: 0,
        },
      ],
      omitted: false,
    },
    timestamp: "",
  });
  await quiet(5 * MINUTE);
  expect(delivered).toHaveLength(0);

  // Latest-turn blocking ask wakes the boss after 5 minutes (askAfterMinutes).
  bosses.observe({
    type: "session-updated",
    sessionId: "b",
    projectId: project,
    asyncQuestions: {
      questions: [
        {
          messageId: "m-block",
          index: 0,
          title: "Drop legacy_mode?",
          mode: "blocking",
          age: 0,
        },
      ],
      omitted: false,
    },
    timestamp: "",
  });
  await quiet(5 * MINUTE - 1);
  expect(delivered).toHaveLength(0);
  await quiet(1);
  expect(delivered).toHaveLength(1);
  const { note } = readWake();
  expect(note).toContain("Drop legacy_mode?");
  expect(note).toContain("Include metrics.json?");

  // Clearing the blocking ask cancels any further wake for it.
  bosses.observe({
    type: "session-updated",
    sessionId: "b",
    projectId: project,
    asyncQuestions: { questions: [], omitted: false },
    timestamp: "",
  });
  await quiet(5 * MINUTE);
  expect(delivered).toHaveLength(1);
});

it("wakes the boss on async asks after newsAfterMinutes without resetting the deadline on new asks", async () => {
  await bossOfTwo();
  bosses.observe({
    type: "session-updated",
    sessionId: "a",
    projectId: project,
    asyncQuestions: {
      questions: [
        {
          messageId: "m1",
          index: 0,
          title: "First optional question?",
          mode: "async",
          age: 0,
        },
      ],
      omitted: false,
    },
    timestamp: "",
  });
  await quiet(20 * MINUTE);
  expect(delivered).toHaveLength(0);

  // A second async ask 20 minutes later must not push the 30-minute deadline out.
  bosses.observe({
    type: "session-updated",
    sessionId: "a",
    projectId: project,
    asyncQuestions: {
      questions: [
        {
          messageId: "m1",
          index: 0,
          title: "First optional question?",
          mode: "async",
          age: 0,
        },
        {
          messageId: "m2",
          index: 0,
          title: "Second optional question?",
          mode: "async",
          age: 0,
        },
      ],
      omitted: false,
    },
    timestamp: "",
  });
  await quiet(10 * MINUTE - 1);
  expect(delivered).toHaveLength(0);
  await quiet(1);
  expect(delivered).toHaveLength(1);
  const { note } = readWake();
  expect(note).toContain("First optional question?");
  expect(note).toContain("Second optional question?");
});

it("wakes the boss at 5s on [YA-DONE scope=all] with inline summary, while scope=step waits for newsAfterMinutes", async () => {
  await bossOfTwo();
  bossState = "idle";
  cacheExpiry = Date.now() + 5 * MINUTE;
  // scope=step stays on the 30-minute news wait.
  turn("a");
  bosses.observe({
    type: "session-updated",
    sessionId: "a",
    projectId: project,
    asyncQuestions: {
      questions: [],
      omitted: false,
      latestDone: {
        scope: "step",
        summary: "Phase 1 parser ready.",
        messageId: "m-step",
        age: 0,
      },
    },
    timestamp: "",
  });
  await quiet(5_000);
  expect(delivered).toHaveLength(0);

  // scope=all wakes after SETTLE_MS (5s) and brings both updates inline.
  turn("b");
  bosses.observe({
    type: "session-updated",
    sessionId: "b",
    projectId: project,
    asyncQuestions: {
      questions: [],
      omitted: false,
      latestDone: {
        scope: "all",
        summary: "Migration verified and committed.",
        messageId: "m-all",
        age: 0,
      },
    },
    timestamp: "",
  });
  await quiet(4_999);
  expect(delivered).toHaveLength(0);
  await quiet(1);
  expect(delivered).toHaveLength(1);
  const { note } = readWake();
  expect(note).toContain(
    "Task complete just now — Migration verified and committed.",
  );
  expect(note).toContain("Step complete");
  expect((await bosses.roster()).members.some((member) => member.done)).toBe(
    false,
  );
  expect(note).toContain("Phase 1 parser ready.");
});

it("cancels a pending [YA-DONE scope=all] wake if the member resumes working or doneAfterMinutes is null", async () => {
  await bossOfTwo();
  bosses.observe({
    type: "session-updated",
    sessionId: "a",
    projectId: project,
    asyncQuestions: {
      questions: [],
      omitted: false,
      latestDone: {
        scope: "all",
        summary: "Initial pass complete.",
        messageId: "m-1",
        age: 0,
      },
    },
    timestamp: "",
  });
  // Member resumes before 5s settle expires -> cancels the wake.
  activity("a", "in-turn");
  // Even a stale unchanged preview arriving mid-turn must not resurrect it.
  bosses.observe({
    type: "session-updated",
    sessionId: "a",
    projectId: project,
    asyncQuestions: {
      questions: [],
      omitted: false,
      latestDone: {
        scope: "all",
        summary: "Initial pass complete.",
        messageId: "m-1",
        age: 0,
      },
    },
    timestamp: "",
  });
  activity("a", "idle");
  await quiet(5_000);
  expect(delivered).toHaveLength(0);

  // Mid-turn [YA-DONE scope=all] does not wake until the turn actually ends.
  activity("a", "in-turn");
  bosses.observe({
    type: "session-updated",
    sessionId: "a",
    projectId: project,
    asyncQuestions: {
      questions: [],
      omitted: false,
      latestDone: {
        scope: "all",
        summary: "Finished after tool cleanup.",
        messageId: "m-mid",
        age: 0,
      },
    },
    timestamp: "",
  });
  await quiet(10_000);
  expect(delivered).toHaveLength(0);
  activity("a", "idle");
  await quiet(4_999);
  expect(delivered).toHaveLength(0);
  await quiet(1);
  expect(delivered).toHaveLength(1);
  expect(readWake().note).toContain("Finished after tool cleanup.");

  // doneAfterMinutes: null suppresses automatic wake for scope=all even when newsAfterMinutes is enabled.
  settings = { enabled: true, doneAfterMinutes: null, newsAfterMinutes: 30 };
  turn("b");
  bosses.observe({
    type: "session-updated",
    sessionId: "b",
    projectId: project,
    asyncQuestions: {
      questions: [],
      omitted: false,
      latestDone: {
        scope: "all",
        summary: "Done quietly.",
        messageId: "m-2",
        age: 0,
      },
    },
    timestamp: "",
  });
  await quiet(35 * MINUTE);
  expect(delivered).toHaveLength(1);
  expect(send("boss", "status?")).toContain("Done quietly.");
});

it("wakes the boss at 5s when a Grok worker finishes a turn with [YA-DONE scope=all]", async () => {
  await bossOfTwo();
  bossState = "idle";
  cacheExpiry = Date.now() + 5 * MINUTE;

  const grokSessionsDir = join(dir, "grok-sessions");
  const cwd = "/work/app";
  const sessionDir = join(grokSessionsDir, encodeURIComponent(cwd), "a");
  await mkdir(sessionDir, { recursive: true });
  const nowIso = new Date().toISOString();
  await writeFile(
    join(sessionDir, "summary.json"),
    JSON.stringify({
      info: { id: "a", cwd },
      created_at: nowIso,
      updated_at: nowIso,
      generated_title: "Grok worker",
      current_model_id: "grok-4.7-build",
    }),
  );
  await writeFile(
    join(sessionDir, "chat_history.jsonl"),
    `${[
      JSON.stringify({
        type: "user",
        prompt_index: 0,
        content: [
          {
            type: "text",
            text: "<user_query>\nBuild the posters.\n</user_query>",
          },
        ],
      }),
      JSON.stringify({
        type: "assistant",
        content:
          "Done.\n\n[YA-DONE scope=all]\nSummary: Three Grok posters rendered cleanly.\n[/YA-DONE]",
        model_id: "grok-4.7-build",
      }),
    ].join("\n")}\n`,
  );

  const reader = new GrokSessionReader({ sessionsDir: grokSessionsDir });
  const bus = new EventBus();
  let resolveUpdated!: () => void;
  const updated = new Promise<void>((resolve) => {
    resolveUpdated = resolve;
  });
  bus.subscribe((event) => {
    bosses.observe(event);
    if (event.type === "session-updated" && event.sessionId === "a") {
      resolveUpdated();
    }
  });
  const publisher = new SupervisorEventPublisher({
    eventBus: bus,
    onSessionSummary: (sid, pid) => reader.getSessionSummary(sid, pid),
    processes: new Map(),
    workerQueue: { length: 0 },
    pendingCreationStarts: () => 0,
    requestMaintenanceSweep: () => {},
  });

  try {
    const grokProc = {
      sessionId: "a",
      projectId: project,
      provider: "grok",
      state: { type: "in-turn" },
      getPendingInputRequest: () => null,
      isRetainingProviderWork: () => false,
    } as unknown as Process;
    publisher.emitProcessActivity(grokProc);
    (grokProc as { state: { type: string } }).state = { type: "idle" };
    publisher.emitProcessActivity(grokProc);

    await updated;
    expect(delivered).toHaveLength(0);
    await quiet(4_999);
    expect(delivered).toHaveLength(0);
    await quiet(1);
    expect(delivered).toHaveLength(1);
    const { note } = readWake();
    expect(note).toContain(
      "Task complete just now — Three Grok posters rendered cleanly.",
    );
  } finally {
    await reader.close();
  }
});

it("says where each question is, so the boss can pass it on", async () => {
  await bossOfTwo();
  bosses.observe({
    type: "session-updated",
    sessionId: "a",
    projectId: project,
    asyncQuestions: {
      questions: [
        { messageId: "m1", index: 0, title: "Split?", mode: "async", age: 0 },
        { messageId: "m1", index: 1, title: "Name?", mode: "async", age: 0 },
      ],
      omitted: false,
    },
    timestamp: "",
  });
  requests.b = {
    id: "req-7",
    sessionId: "b",
    type: "question",
    prompt: "Which?",
    toolInput: { questions: [{ question: "Which one?" }] },
    timestamp: "",
  };
  bosses.observe({
    type: "process-state-changed",
    sessionId: "b",
    projectId: project,
    activity: "waiting-input",
    timestamp: "",
  });
  const { note } = splitProjectBossNote(send("boss", "Anything?"));
  expect(note).toContain("async ask: Split? / Name? [ask=m1:0 ask=m1:1]");
  expect(note).toContain("asks: Which one? [request=req-7]");
});

it("tells the boss of a direct answer with its next message, waking it for none", async () => {
  await bossOfTwo();
  const answer = {
    sessionId: "a",
    pointer: "ask=m1:0",
    answer: "Yes,\nsplit it",
  };
  expect(await bosses.noteDirectAnswer(answer)).toBe(true);
  // Nobody's boss hears of a session outside the roster.
  expect(await bosses.noteDirectAnswer({ ...answer, sessionId: "x" })).toBe(
    false,
  );
  await quiet(24 * 60 * MINUTE);
  expect(delivered).toEqual([]);

  const line = 'User answered a (ask=m1:0): "Yes, split it"';
  // Lost with its message, it waits for the next one, also over a restart.
  lose("boss", prepare("boss", "never read"));
  bosses = connect();
  expect(send("boss", "next")).toContain(line);
  expect(send("boss", "again")).not.toContain("User answered");
});

it("keeps an answer through a compaction, and drops it with its session", async () => {
  await bossOfTwo();
  await bosses.noteDirectAnswer({
    sessionId: "a",
    pointer: "request=r1",
    answer: "Drop it",
  });
  await bosses.noteDirectAnswer({
    sessionId: "b",
    pointer: "request=r2",
    answer: "Keep it",
  });
  await bosses.end("b");
  bosses.compacted("boss");
  const { note } = splitProjectBossNote(send("boss", "next"));
  expect(note).toContain('User answered a (request=r1): "Drop it"');
  expect(note).not.toContain("Keep it");
});

it("forgets the answers of a session that leaves, also when it comes back", async () => {
  await bossOfTwo();
  for (const sessionId of ["a", "b"])
    await bosses.noteDirectAnswer({
      sessionId,
      pointer: "request=r1",
      answer: `from ${sessionId}`,
    });
  // Taken off by the user, and by the boss itself.
  await bosses.end("a");
  await bosses.setByBoss("boss", "b", false);
  await bosses.addMember("a", project);
  await bosses.setByBoss("boss", "b", true);
  expect(send("boss", "next")).not.toContain("User answered");
});
