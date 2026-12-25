import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ProjectBossSettings,
  splitProjectBossNote,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import type { UserMessage } from "../../src/sdk/types.js";
import { ProjectBossService } from "../../src/services/ProjectBossService.js";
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
let delivered: Array<{ sessionId: string; message: UserMessage }>;
let cancelled: string[];
let bosses: ProjectBossService;

const projectOf = (sessionId: string) =>
  sessionId.startsWith("lib-") ? other : project;

function connect(): ProjectBossService {
  return new ProjectBossService({
    metadata,
    settings: () => settings,
    projectName: (id) => (id === project ? "App" : "Lib"),
    createdSessions: (id) => created[id] ?? [],
    describe: async (id) =>
      id === "missing"
        ? undefined
        : { projectId: projectOf(id), provider: "claude", title: `T-${id}` },
    liveState: (id) => (id === "live" ? "working" : undefined),
    deliver: async (sessionId, message) => {
      delivered.push({ sessionId, message });
      return { accepted: true };
    },
    cancel: (_sessionId, tempId) => {
      cancelled.push(tempId);
    },
  });
}

/** What the session's provider would be sent. */
function send(
  sessionId: string,
  text: string,
  extra: Partial<UserMessage> = {},
) {
  return bosses.prepareInput(
    sessionId,
    projectOf(sessionId),
    { text, ...extra },
    [],
  ).text;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "project-boss-"));
  metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  settings = { enabled: true };
  created = {};
  delivered = [];
  cancelled = [];
  bosses = connect();
});

afterEach(async () => {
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
  expect(first.note).toContain("boss session for the project App (/work/app)");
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
  expect(note).toContain("New for App (/work/app), costs $& each.");
  expect(note).toContain("session a");
});

it("does nothing while turned off", async () => {
  await bosses.makeBoss("boss");
  settings = { enabled: false };
  expect(send("boss", "hi")).toBe("hi");
  expect(send("b", "/boss")).toBe("/boss");
  expect(await bosses.roster()).toEqual({
    enabled: false,
    bosses: [],
    members: [],
  });
  await expect(bosses.makeBoss("b")).rejects.toMatchObject({ status: 403 });
});

it("owes a note again when the message that carried it is never sent", async () => {
  await bosses.makeBoss("boss");
  bosses.inputDropped("boss", send("boss", "never mind"));
  expect(send("boss", "hello")).toContain("You are the boss session");

  await bosses.addMember("a", project);
  await bosses.addMember("b", project);
  const dropped = send("boss", "never mind");
  await bosses.end("b");
  await bosses.addMember("c", project);
  bosses.inputDropped("boss", dropped);
  const { note } = splitProjectBossNote(send("boss", "hello"));
  expect(note).toContain("session a");
  expect(note).toContain("session c");
  // It never heard that b joined, so its leaving is not news either.
  expect(note).not.toContain("session b");
  expect(send("boss", "hello")).toBe("hello");
});

it("starts a boss once, and takes back a start it has not read", async () => {
  await Promise.all([bosses.makeBoss("boss"), bosses.makeBoss("boss")]);
  expect(delivered).toHaveLength(1);
  const start = send("boss", delivered[0]!.message.text);
  await bosses.end("boss");
  expect(cancelled).toEqual([delivered[0]!.message.tempId]);
  bosses.inputDropped("boss", start);
  expect(send("boss", "hello")).toBe("hello");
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
