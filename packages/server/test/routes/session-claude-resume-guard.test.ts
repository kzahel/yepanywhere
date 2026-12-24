import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getClaudeResumeBlockerFromReader } from "../../src/routes/session-claude-resume-guard.js";
import { ClaudeTranscriptCache } from "../../src/sessions/claude-transcript-cache.js";
import { MergedSessionReader } from "../../src/sessions/merged-reader.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { captureWarnings, expectWithout } from "../utils/warnings.js";

const projectId = "project" as UrlProjectId;
type Row = { uuid: string } & Record<string, unknown>;

let dir: string;
let reader: ClaudeSessionReader;
let complete: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ya-claude-resume-guard-"));
  reader = new ClaudeSessionReader({
    sessionDir: dir,
    transcriptCache: new ClaudeTranscriptCache(),
  });
  complete = vi.spyOn(reader, "getSession");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await reader.close();
  await rm(dir, { recursive: true, force: true });
});

let second = 0;
const row = (
  type: string,
  uuid: string,
  parentUuid: string | null,
  extra: Record<string, unknown> = {},
): Row => ({
  type,
  uuid,
  parentUuid,
  timestamp: new Date(Date.UTC(2026, 11, 1, 0, 0, second++)).toISOString(),
  ...extra,
});
const user = (uuid: string, parent: string | null) =>
  row("user", uuid, parent, { message: { role: "user", content: uuid } });
const good = (uuid: string, parent: string | null) =>
  row("assistant", uuid, parent, {
    message: { role: "assistant", id: `msg-${uuid}`, content: [] },
  });
const failed = (uuid: string, parent: string | null) =>
  row("assistant", uuid, parent, {
    isApiErrorMessage: true,
    apiErrorStatus: 529,
    message: { role: "assistant", id: `msg-${uuid}`, content: [] },
  });
const write = (rows: Row[]) =>
  writeFile(
    join(dir, "session.jsonl"),
    rows.map((r) => `${JSON.stringify(r)}\n`).join(""),
  );

/** The bounded answer, which must be the complete read's. */
async function check(source: ClaudeSessionReader | MergedSessionReader) {
  const blocker = await getClaudeResumeBlockerFromReader(
    source,
    "session",
    projectId,
  );
  const calls = complete.mock.calls.length;
  const whole = await getClaudeResumeBlockerFromReader(
    { getSession: reader.getSession.bind(reader) } as never,
    "session",
    projectId,
  );
  expect(blocker).toEqual(whole);
  return { blocker, usedCompleteRead: calls > 0 };
}

it.each<[string, () => Row[], string | null | undefined]>([
  [
    "a good latest assistant row",
    () => [user("u", null), failed("e", "u"), user("u2", "e"), good("a", "u2")],
    null,
  ],
  [
    "an error tail behind a good row, whatever lies between them",
    () => [
      user("u", null),
      good("a", "u"),
      user("u2", "a"),
      failed("e1", "u2"),
      row("system", "s", "e1", { subtype: "api_error" }),
      user("u3", "s"),
      failed("e2", "u3"),
      row("attachment", "t", "e2"),
    ],
    "a",
  ],
  [
    "an error with no good row before it",
    () => [user("u", null), failed("e", "u")],
    undefined,
  ],
  [
    // The newest row in the file is good, but on a branch left behind.
    "the current branch, not the newest rows in the file",
    () => {
      const abandoned = good("late-write", "u");
      const rows = [
        user("u", null),
        good("a", "u"),
        user("u2", "a"),
        failed("e", "u2"),
      ];
      return [...rows, { ...abandoned, timestamp: "2026-11-01T00:00:00Z" }];
    },
    "a",
  ],
  [
    "a branch bridged by a progress parent",
    () => [
      user("u", null),
      good("a", "u"),
      row("progress", "p", "a"),
      user("u2", "p"),
      failed("e", "u2"),
    ],
    "a",
  ],
  [
    "a child saved before its parent",
    () => [
      user("u", null),
      good("a", "u"),
      failed("e", "late"),
      user("u2", "a"),
      { ...user("late", "u2"), timestamp: "2026-11-01T00:00:00Z" },
    ],
    "a",
  ],
])("settles on %s without a complete read", async (_name, rows, resumeAt) => {
  await write(rows());
  const { blocker, usedCompleteRead } = await check(reader);
  expect(usedCompleteRead).toBe(false);
  if (resumeAt === null) expect(blocker).toBeNull();
  else {
    expect(blocker).toMatchObject({ recovery: "handoff-required" });
    expect(blocker?.resumeAtMessageId).toBe(resumeAt);
  }
});

it.each([
  ["bridges", false, "previous"],
  // The branch runs through the older row, which the first read misses.
  ["does not bridge", true, "p"],
])(
  "%s a progress parent before the read reaches the file's start",
  async (_name, reused, resumeAt) => {
    const far = row("attachment", "far", "u", { data: "x".repeat(200 * 1024) });
    await write([
      user("u", null),
      ...(reused ? [good("p", "u")] : []),
      far,
      good("previous", "far"),
      row("progress", "p", "previous"),
      user("u2", "p"),
      failed("e", "u2"),
    ]);
    const { blocker, usedCompleteRead } = await check(reader);
    expect(blocker?.resumeAtMessageId).toBe(resumeAt);
    expect(usedCompleteRead).toBe(false);
  },
);

it("answers from the root that holds the session", async () => {
  await write([user("u", null), good("a", "u"), failed("e", "a")]);
  const empty = new ClaudeSessionReader({
    sessionDir: join(dir, "none"),
    transcriptCache: new ClaudeTranscriptCache(),
  });
  const { blocker, usedCompleteRead } = await check(
    new MergedSessionReader([empty, reader]),
  );
  expect(blocker?.resumeAtMessageId).toBe("a");
  expect(usedCompleteRead).toBe(false);
  await expect(
    getClaudeResumeBlockerFromReader(empty, "session", projectId),
  ).resolves.toBeNull();
});

it("takes the complete read when the index is off", async () => {
  await write([user("u", null), good("a", "u"), failed("e", "a")]);
  reader = new ClaudeSessionReader({
    sessionDir: dir,
    transcriptCache: new ClaudeTranscriptCache({ maxSourceBytes: 0 }),
  });
  complete = vi.spyOn(reader, "getSession");
  const { blocker, usedCompleteRead } = await check(reader);
  expect(blocker?.resumeAtMessageId).toBe("a");
  expect(usedCompleteRead).toBe(true);
});

it("reports a failed walk whatever the file's size, even when the complete read fails too", async () => {
  await write([user("u", null), good("a", "u"), failed("e", "a")]);
  const cache = new ClaudeTranscriptCache();
  reader = new ClaudeSessionReader({ sessionDir: dir, transcriptCache: cache });
  vi.spyOn(cache, "loadIndexed").mockRejectedValue(
    Object.assign(new Error(`disk I/O error in ${dir}`), {
      code: "ERR_SQLITE_ERROR",
    }),
  );
  const warnings = captureWarnings();
  const guard = () =>
    getClaudeResumeBlockerFromReader(reader, "session", projectId);
  expect((await guard())?.resumeAtMessageId).toBe("a");
  vi.spyOn(cache, "load").mockRejectedValue(new Error("gone"));
  await expect(guard()).rejects.toThrow("gone");
  const report = {
    event: "claude_full_read_fallback",
    consumer: "resume_guard",
    sessionId: "session",
    reason: "error",
    errorCode: "ERR_SQLITE_ERROR",
  };
  expect(warnings.all()).toMatchObject([report, report]);
  expectWithout(warnings.all(), dir);
});

it("follows an append that turns a safe tail into a blocked one", async () => {
  await write([user("u", null), good("a", "u")]);
  expect((await check(reader)).blocker).toBeNull();
  await appendFile(
    join(dir, "session.jsonl"),
    `${JSON.stringify(user("u2", "a"))}\n${JSON.stringify(failed("e", "u2"))}`,
  );
  complete.mockClear();
  const { blocker, usedCompleteRead } = await check(reader);
  expect(blocker).toMatchObject({
    messageId: "msg-e",
    apiErrorStatus: 529,
    resumeAtMessageId: "a",
  });
  expect(usedCompleteRead).toBe(false);
});
