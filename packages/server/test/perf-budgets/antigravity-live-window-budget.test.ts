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
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AntigravitySplitSampler,
  antigravitySplitCheck,
} from "../../src/sdk/providers/antigravity-live-advance.js";
import {
  AntigravityLiveProjection,
  type AntigravitySplitCheck,
  EMPTY_ANTIGRAVITY_LOG,
  setAntigravityLiveLimitsForTests,
} from "../../src/sdk/providers/antigravity-live-projection.js";
import { ownAntigravitySession } from "../../src/sdk/providers/antigravity-owners.js";
import type { SDKMessage } from "../../src/sdk/types.js";
import { readAntigravityResumePoint } from "../../src/sessions/antigravity-log-window.js";
import { closeAntigravitySummaryReaders } from "../../src/sessions/antigravity-metadata.js";
import { AntigravitySessionReader } from "../../src/sessions/antigravity-reader.js";
import { transcriptMessages } from "../sessions/provider-session-fixtures.js";
import { writeAntigravitySummaries } from "../utils/antigravity-store.js";
import { withFsCounters } from "./helpers/fs-counter.js";

// The production byte and row limits (topics/antigravity.md, "Live memory").
const MiB = 1024 * 1024;
const SOFT_BYTES = 2 * MiB;
const CAP_BYTES = 8 * MiB;
const CAP_ROWS = 10_000;
/**
 * A 4 MiB log page of records too large to keep while its start is found, so
 * each is read twice, then a read chunk past it and the title's head.
 */
const PAGE_READ_BYTES = 10 * MiB;

const ID = "c0ffee00-0000-4000-8000-000000000204";
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  setAntigravityLiveLimitsForTests();
  await closeAntigravitySummaryReaders();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

const row = (uuid: string, type: "user" | "assistant", content: string) =>
  ({ type, uuid, message: { role: type, content } }) as SDKMessage;
const heldBytes = (live: AntigravityLiveProjection) =>
  live
    .peek()
    .reduce(
      (total, message) => total + Buffer.byteLength(JSON.stringify(message)),
      0,
    );

/** A turn's two log records: prompt `P<n>`, then reply `R<n>` and filler. */
function records(turn: number, filler: string): [string, string] {
  // In agy's key order, which the reader's record heads rely on.
  const line = (step: number, source: string, type: string, content: string) =>
    `${JSON.stringify({
      step_index: step,
      source,
      type,
      status: "DONE",
      created_at: "2026-12-24T08:00:00Z",
      content,
    })}\n`;
  return [
    line(
      turn * 2,
      "USER_EXPLICIT",
      "USER_INPUT",
      `<USER_REQUEST>\nP${turn}\n</USER_REQUEST>`,
    ),
    line(turn * 2 + 1, "MODEL", "PLANNER_RESPONSE", `R${turn} ${filler}`),
  ];
}

/**
 * A conversation resumed after `coldTurns` logged turns, driven as the
 * provider drives it: a candidate is sampled as each prompt is sent, and
 * `agy` logs each record as its row arrives.
 */
async function liveSession(options: { coldTurns: number; filler: string }) {
  // Only the wait for Process's replay buffer is shortened.
  setAntigravityLiveLimitsForTests({ splitAgeMs: 0 });
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "ya-agy-live-budget-")),
  );
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  await mkdir(project);
  const store = join(root, "antigravity-cli");
  const scope = join(store, "conversations");
  await writeAntigravitySummaries(store, [
    { id: ID, cwd: project, title: "Live" },
  ]);
  await writeFile(join(scope, `${ID}.db`), "opaque");
  const brain = join(store, "brain");
  const logs = join(brain, ID, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  const log = join(logs, "transcript_full.jsonl");
  await writeFile(
    log,
    Array.from({ length: options.coldTurns }, (_, n) =>
      records(n, options.filler).join(""),
    ).join(""),
  );

  const point = options.coldTurns
    ? await readAntigravityResumePoint(scope, ID)
    : { status: "known" as const, boundary: EMPTY_ANTIGRAVITY_LOG };
  if (point.status !== "known") throw new Error("Expected a resume point");
  const prove = antigravitySplitCheck(scope, ID);
  /** Off: the log proves no split, as when it is damaged or replaced. */
  const proof = { on: true };
  let checking: Promise<unknown> = Promise.resolve();
  const check: AntigravitySplitCheck = (...args) => {
    const result = proof.on ? prove(...args) : Promise.resolve(undefined);
    checking = result;
    return result;
  };
  const owner = ownAntigravitySession(scope, ID);
  cleanup.push(() => owner.release());
  const live = owner.open(point.boundary, check);
  const sampler = new AntigravitySplitSampler(scope, ID);
  sampler.prepare();
  // A new conversation has no log to resolve until its first turn.
  if (options.coldTurns)
    await vi.waitFor(() => expect(sampler.sample(live.seq)).toBeDefined());
  /** Every check a row started, and any that one led to, has ended. */
  const settled = async () => {
    for (let last: unknown; last !== checking; ) {
      last = checking;
      await checking;
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  let next = options.coldTurns;
  const turn = async () => {
    const n = next++;
    const [prompt, reply] = records(n, options.filler);
    const seq = live.seq;
    owner.record(row(`live-p${n}`, "user", `P${n}`));
    const candidate = sampler.sample(seq);
    if (candidate && candidate !== "foreign") live.addCandidate(candidate);
    await appendFile(log, prompt);
    owner.record(row(`live-r${n}`, "assistant", `R${n} ${options.filler}`));
    await appendFile(log, reply);
    await settled();
    return n;
  };

  const reader = new AntigravitySessionReader({
    projectPath: project,
    sessionsDir: scope,
  });
  cleanup.push(() => reader.close());
  const read = async (after?: string) => {
    const { result, counts } = await withFsCounters({ root: brain }, () =>
      reader.getSession(ID, toUrlProjectId(project), after, {
        tailCompactions: 2,
      }),
    );
    const messages = transcriptMessages(result, "antigravity");
    return {
      ids: messages.map((message) => String(message.uuid)),
      /** `P<n>` and `R<n>`, in the order shown. */
      turns: messages.map((message) =>
        String(message.message?.content).split(" ", 1).join(),
      ),
      complete: result?.transcriptComplete !== false,
      bytesRead: counts.bytesRead,
    };
  };
  return { live, proof, turn, read, brain };
}

/** `P<n>`, `R<n>` through the last turn, for as many as are shown. */
function expectNewestTurnsOnce(turns: string[], last: number) {
  const all = Array.from({ length: last + 1 }, (_, n) => [
    `P${n}`,
    `R${n}`,
  ]).flat();
  expect(turns.length).toBeGreaterThan(2);
  expect(turns).toEqual(all.slice(-turns.length));
}

describe("an Antigravity live owner's window", () => {
  it("advances through the log for the span it retires, not for the history before it, and stays under the soft budget", async () => {
    const filler = "x".repeat(256 * 1024);
    const bytesRead: number[] = [];
    for (const coldTurns of [4, 40]) {
      const s = await liveSession({ coldTurns, filler });
      const opened = s.live.boundary.step;
      let last = 0;
      const { counts } = await withFsCounters({ root: s.brain }, async () => {
        for (let i = 0; i < 24; i++) {
          last = await s.turn();
          // At most the turn that went over the budget is still held.
          expect(heldBytes(s.live)).toBeLessThan(
            SOFT_BYTES + filler.length + 4096,
          );
        }
      });
      bytesRead.push(counts.bytesRead);
      expect(s.live.generation).toBeGreaterThanOrEqual(2);
      expect(s.live.boundary.step).toBeGreaterThan(opened + 16);
      expect(s.live.incomplete).toBe(false);
      const page = await s.read();
      expectNewestTurnsOnce(page.turns, last);
      expect(page.complete).toBe(true);
    }
    expect(bytesRead[1]! / bytesRead[0]!).toBeLessThanOrEqual(1.2);
  });

  it("holds at most 10,000 rows and remembers at most 10,000 that left, keeping the newest", () => {
    const live = new AntigravityLiveProjection(EMPTY_ANTIGRAVITY_LOG);
    const total = CAP_ROWS * 2 + 500;
    for (let n = 0; n < CAP_ROWS; n++)
      live.record(row(`r${n}`, "assistant", "x"));
    expect(live.incomplete).toBe(false);
    for (let n = CAP_ROWS; n < total; n++)
      live.record(row(`r${n}`, "assistant", "x"));
    const held = live.peek();
    expect(held).toHaveLength(CAP_ROWS);
    expect(held[0]!.uuid).toBe(`r${total - CAP_ROWS}`);
    expect(held.at(-1)!.uuid).toBe(`r${total - 1}`);
    expect(live.retiredIds()).toHaveLength(CAP_ROWS);
    expect(live.incomplete).toBe(true);
  });

  it("holds at most 8 MiB while the log proves no split, says rows are missing, and serves them all once one is proven", async () => {
    const filler = "x".repeat(MiB);
    const s = await liveSession({ coldTurns: 0, filler });
    s.proof.on = false;
    let last = 0;
    for (let i = 0; i < 12; i++) {
      last = await s.turn();
      expect(heldBytes(s.live)).toBeLessThanOrEqual(CAP_BYTES);
    }
    expect(s.live.boundary).toEqual(EMPTY_ANTIGRAVITY_LOG);
    expect(s.live.incomplete).toBe(true);
    const capped = await s.read();
    expect(capped.complete).toBe(false);
    expect(capped.turns).not.toContain("R0");
    expectNewestTurnsOnce(capped.turns, last);

    s.proof.on = true;
    last = await s.turn();
    expect(s.live.boundary.step).toBe(last * 2 - 1);
    expect(s.live.incomplete).toBe(false);
    const moved = await s.read();
    expect(moved.complete).toBe(true);
    expectNewestTurnsOnce(moved.turns, last);
  });

  it("answers a cursor on a retired row with one bounded replacement page, and one on a held row with only what follows it", async () => {
    const filler = "x".repeat(256 * 1024);
    const bytesRead: number[] = [];
    // Both histories are longer than a page.
    for (const coldTurns of [20, 80]) {
      const s = await liveSession({ coldTurns, filler });
      const cursor = `live-r${await s.turn()}`;
      expect(await s.read(cursor)).toMatchObject({ ids: [cursor] });
      let last = 0;
      while (!s.live.retired(cursor)) last = await s.turn();
      last = await s.turn();

      // The client replaces its window: the cursor is not in the answer,
      // and its turn is, once, under the log's ID.
      const replacement = await s.read(cursor);
      expect(replacement.ids).not.toContain(cursor);
      expect(replacement.turns).toContain(`R${coldTurns}`);
      expectNewestTurnsOnce(replacement.turns, last);
      expect(new Set(replacement.ids).size).toBe(replacement.ids.length);
      expect(replacement.complete).toBe(true);
      expect(replacement.bytesRead).toBeLessThan(PAGE_READ_BYTES);
      bytesRead.push(replacement.bytesRead);

      // From the row the client holds now, it is incremental again.
      const newest = replacement.ids.at(-1)!;
      expect(newest).toBe(`live-r${last}`);
      const after = await s.turn();
      const caughtUp = await s.read(newest);
      expect(caughtUp.turns).toEqual([`R${last}`, `P${after}`, `R${after}`]);
      // The source checks and the title: a fixed amount, far under a page.
      expect(caughtUp.bytesRead).toBeLessThan(MiB / 2);
    }
    expect(bytesRead[1]! / bytesRead[0]!).toBeLessThanOrEqual(1.2);
  });
});
