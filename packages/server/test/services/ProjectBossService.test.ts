import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ProjectBossSettings,
  splitProjectBossNote,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type AgentApiReach,
  bossApiInstructions,
  yaV0Command,
} from "../../src/agent-api/command-instructions.js";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import type { UserMessage } from "../../src/sdk/types.js";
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
let reach: AgentApiReach;
let bosses: ProjectBossService;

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
            title: `T-${id}`,
            transcript: `/native/${id}.jsonl`,
            conversation: `/data/${id}.md`,
          },
    refreshConversations: (ids) => refreshed.push(...ids),
    liveState: (id) => (id === "live" ? "working" : undefined),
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
  delivered = [];
  cancelled = [];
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
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
  expect(works).not.toMatch(/\{\{|AGENT_YA|\/v0\//);
  expect(works).toContain("follow-up with `User representative: `");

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
});

it("writes a command that Windows shells read", () => {
  const command = yaV0Command(
    "win32",
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\ya\\ya-v0.mjs",
  );
  expect(command).toBe('"C:/Program Files/nodejs/node.exe" "C:/ya/ya-v0.mjs"');
  expect(
    bossApiInstructions("commands", project, "", "win32", command),
  ).toContain("In PowerShell put `& ` in front");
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
