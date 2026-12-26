import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeSessionEntry } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DurableClaudeSourceIndex } from "../../src/sessions/claude-durable-index.js";
import {
  ClaudeTranscriptCache,
  createClaudeTranscriptCache,
} from "../../src/sessions/claude-transcript-cache.js";
import { buildDag } from "../../src/sessions/dag.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { openCacheDatabase } from "../../src/storage/cache-sqlite.js";

type Row = Record<string, unknown> & { type: string; uuid: string };

let dir: string;
let file: string;
let db: ReturnType<typeof openCacheDatabase>;
let durable: ClaudeTranscriptCache;
let memory: ClaudeTranscriptCache;

const open = () => {
  db = openCacheDatabase({ dataDir: join(dir, "profile") });
  durable = createClaudeTranscriptCache(db);
};
const close = async () => {
  await durable.close();
  db.close();
};
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ya-claude-forward-parent-"));
  file = join(dir, "session.jsonl");
  memory = new ClaudeTranscriptCache();
  open();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await close();
  await rm(dir, { recursive: true, force: true });
});

const at = (second: number) =>
  new Date(Date.UTC(2026, 11, 1, 0, 0, second)).toISOString();
function row(
  type: string,
  uuid: string,
  parentUuid: string | null,
  second: number,
  extra: Record<string, unknown> = {},
): Row {
  return {
    type,
    uuid,
    parentUuid,
    timestamp: at(second),
    ...(type === "user" || type === "assistant"
      ? { message: { role: type, content: [{ type: "text", text: uuid }] } }
      : {}),
    ...extra,
  };
}
const boundary = (uuid: string, logicalParentUuid: string, second: number) =>
  row("system", uuid, null, second, {
    subtype: "compact_boundary",
    logicalParentUuid,
  });
const jsonl = (rows: Row[]) =>
  rows.map((r) => `${JSON.stringify(r)}\n`).join("");

function savedActive(path: string): string[] {
  const statement = db.prepare(
    "SELECT uuid FROM claude_transcript_nodes n JOIN claude_transcript_sources s ON s.generation=n.generation WHERE s.path=? AND n.active=1",
  );
  try {
    return statement
      .all<{ uuid: string }>(path)
      .map(({ uuid }) => JSON.parse(uuid) as string);
  } finally {
    statement.finalize();
  }
}

/** Both indexes and the bounded walk against `buildDag` over every row. */
async function expectParity(rows: Row[], context = "") {
  const dag = buildDag(rows as unknown as ClaudeSessionEntry[]);
  const tip = dag.tip?.uuid ?? null;
  const branch = dag.activeBranch.map((node) => node.uuid).reverse();
  const active = [...branch].sort();

  const saved = (await durable.loadIndexed(file))!.sourceIndex!;
  expect(saved, context).toBeInstanceOf(DurableClaudeSourceIndex);
  expect(saved.certifiedTip(), context).toBe(tip);
  expect(
    savedActive(file).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    context,
  ).toEqual(active);

  const held = (await memory.loadIndexed(file))!.sourceIndex!;
  expect(held.certifiedTip(), context).toBe(tip);
  expect(
    [
      ...new Set(
        [...held.nodeFacts()].filter((n) => n.active).map((n) => n.uuid),
      ),
    ].sort(),
    context,
  ).toEqual(active);

  for (const transcriptCache of [durable, memory]) {
    const visited: string[] = [];
    const walk = await new ClaudeSessionReader({
      sessionDir: dir,
      transcriptCache,
    }).walkCurrentBranch("session", (raw) => {
      visited.push((raw as unknown as Row).uuid);
      return false;
    });
    expect(walk, context).toBe("root");
    expect(visited, context).toEqual(branch);
  }
  return saved as DurableClaudeSourceIndex;
}

describe.each([
  ["in one process", false],
  ["after a restart", true],
])("a row that arrives after one naming it as parent, %s", (_name, restart) => {
  it.each<[string, Row[], Row, string]>([
    [
      // `early` stays the newest leaf: `late` has a child.
      "keeps the child as the tip",
      [
        row("user", "u", null, 1),
        row("assistant", "a", "u", 2),
        row("assistant", "early", "late", 2),
        row("assistant", "b", "a", 3),
      ],
      row("user", "late", "b", 4),
      "early",
    ],
    [
      // The bridge makes `child`'s branch longer than the tied tip's.
      "breaks a timestamp tie through a progress row",
      [
        row("user", "u", null, 1),
        row("assistant", "a", "u", 2),
        row("user", "a2", "a", 3),
        row("user", "child", "p", 9),
        row("assistant", "other", "u", 9),
      ],
      { ...row("progress", "p", "a2", 9) },
      "child",
    ],
    [
      "breaks a timestamp tie through the parent's own branch",
      [
        row("user", "u", null, 1),
        row("assistant", "child", "late", 9),
        row("assistant", "a", "u", 9),
      ],
      row("user", "late", "a", 9),
      "child",
    ],
    [
      // The branch no longer bridges the boundary by file order.
      "re-routes a compaction boundary's logical parent",
      [
        row("user", "u", null, 1),
        row("assistant", "a", "u", 2),
        boundary("c", "late", 3),
        row("user", "u2", "c", 4),
      ],
      row("assistant", "late", "u2", 5),
      "late",
    ],
  ])("%s", async (_case, before, late, tip) => {
    await writeFile(file, jsonl(before));
    const first = await expectParity(before);
    expect(first.certifiedTip()).not.toBe(tip);
    if (restart) {
      await close();
      open();
    }
    // Held out while unterminated, but served: the same answer applies.
    await appendFile(file, JSON.stringify(late));
    expect((await durable.loadIndexed(file))!.sourceIndex!.certifiedTip()).toBe(
      tip,
    );
    await appendFile(file, "\n");
    const settled = await expectParity([...before, late]);
    expect(settled.certifiedTip()).toBe(tip);

    // Resolved, so ordinary appends extend the saved generation again.
    const next = row("assistant", "next", tip, 20);
    await appendFile(file, jsonl([next]));
    const extended = await expectParity([...before, late, next]);
    expect(extended.accepted.generation).toBe(settled.accepted.generation);
  });
});

it("remembers a parent named by a row that an append saved", async () => {
  const rows = [row("user", "u", null, 1), row("assistant", "a", "u", 2)];
  await writeFile(file, jsonl(rows));
  const { generation } = (await expectParity(rows)).accepted;
  // Each extends the saved generation; the progress row names `late`.
  rows.push(
    row("progress", "p", "late", 3),
    { ...boundary("c", "late", 3), parentUuid: "a" },
    row("user", "u2", "c", 4),
  );
  await appendFile(file, jsonl(rows.slice(2)));
  expect((await expectParity(rows)).accepted.generation).toBe(generation);
  await close();
  open();
  rows.push(row("assistant", "late", "u2", 5));
  await appendFile(file, jsonl(rows.slice(-1)));
  expect((await expectParity(rows)).accepted.generation).not.toBe(generation);
});

it("does not certify an index an older writer saved, and rebuilds its facts on the next append", async () => {
  const rows = [
    row("user", "u", null, 1),
    row("assistant", "early", "late", 2),
    row("assistant", "b", "u", 3),
  ];
  await writeFile(file, jsonl(rows));
  const { generation } = (await expectParity(rows)).accepted;
  const saved = db.prepare(
    "UPDATE claude_transcript_sources SET header=json_set(header,'$.writerVersion',1)",
  );
  saved.run();
  saved.finalize();
  const facts = db.prepare(
    "DELETE FROM claude_transcript_nodes WHERE active NOT IN (0,1)",
  );
  expect(facts.run().changes).toBe(1);
  facts.finalize();
  await close();
  open();

  const old = (await durable.loadIndexed(file))!.sourceIndex;
  expect((old as DurableClaudeSourceIndex).accepted.generation).toBe(
    generation,
  );
  expect(old!.certifiedTip()).toBeUndefined();
  rows.push(row("user", "late", "b", 4));
  await appendFile(file, jsonl(rows.slice(-1)));
  expect((await expectParity(rows)).certifiedTip()).toBe("early");
});

/** A small deterministic generator, so a failing seed can be run again. */
function random(seed: number) {
  let state = seed * 2654435761;
  return (below: number) => {
    state = (Math.imul(state ^ (state >>> 15), 2246822519) + 1) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) % below;
  };
}

// The 120 disk-backed comparisons and restarts exceeded 5 s in Actions
// job 160458145623. Allow 3x that lower bound for the full sweep.
it("agrees with buildDag on random out-of-order transcripts", async () => {
  let extended = 0;
  let rebuilt = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const pick = random(seed);
    await writeFile(file, "");
    const rows: Row[] = [];
    // A UUID can be named as a parent before, or without ever, arriving.
    const unborn: string[] = [];
    let second = 1;
    let made = 0;
    let generation: string | undefined;
    for (let batch = 0; batch < 10; batch++) {
      const added: Row[] = [];
      for (let n = pick(3) + 1; n > 0; n--) {
        const all = [...rows, ...added];
        const tip = buildDag(all as unknown as ClaudeSessionEntry[]).tip?.uuid;
        const parentKind = pick(10);
        let parent: string | null = tip ?? null;
        if (parentKind === 0 && all.length) {
          parent = all[pick(all.length)]!.uuid;
        } else if (parentKind === 1) {
          parent = `s${seed}-n${++made}`;
          unborn.push(parent);
        }
        const uuid =
          unborn.length && pick(4) === 0
            ? unborn.splice(pick(unborn.length), 1)[0]!
            : `s${seed}-n${++made}`;
        if (pick(3) === 0) second++;
        const kind = pick(10);
        added.push(
          kind === 0
            ? boundary(uuid, parent ?? "elsewhere", second)
            : row(
                kind < 3
                  ? "progress"
                  : kind === 3
                    ? "system"
                    : kind < 7
                      ? "user"
                      : "assistant",
                uuid,
                parent,
                second,
              ),
        );
      }
      rows.push(...added);
      await appendFile(file, jsonl(added));
      if (pick(4) === 0) {
        await close();
        open();
      }
      const saved = await expectParity(rows, `seed ${seed}, batch ${batch}`);
      if (generation === saved.accepted.generation) extended++;
      else rebuilt++;
      generation = saved.accepted.generation;
    }
  }
  // Both paths ran, or the comparison above proved nothing about one of them.
  expect(extended).toBeGreaterThan(20);
  expect(rebuilt).toBeGreaterThan(20);
}, 15_000);
