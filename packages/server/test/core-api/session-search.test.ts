import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EMPTY_LIMITED_USER_GRANTS } from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SUPERUSER } from "../../src/auth/principal.js";
import type {
  ApiSession,
  ApiSessionSearch,
} from "../../src/core-api/contracts.js";
import type { ApiPrincipal } from "../../src/core-api/peer-policy.js";
import type { ApiReadInput } from "../../src/core-api/read-port.js";
import { CoreApi, type CoreApiSources } from "../../src/core-api/service.js";
import { readAntigravitySearchText } from "../../src/sessions/antigravity-search-text.js";
import { readIssueTextBatch } from "../../src/sessions/issue-text-reader.js";
import {
  listTranscriptFiles,
  searchTranscriptFile,
} from "../../src/sessions/transcript-file-search.js";

const NOW = Date.now();
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ya-search-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function save(path: string, records: unknown[]) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    records.map((record) => `${JSON.stringify(record)}\n`).join(""),
  );
  return path;
}

const claude = (
  uuid: string,
  type: "user" | "assistant",
  text: string,
  hours: number,
) => ({
  type,
  uuid,
  timestamp: ago(hours),
  message: { role: type, content: [{ type: "text", text }] },
});

const claudePath = (id: string) => join(root, "claude", "p", `${id}.jsonl`);
const AGY = "11111111-2222-4333-8444-555555555555";

/** Real files and readers behind a catalog that says what the test says. */
async function fixture() {
  await save(claudePath("recent"), [
    claude("old", "user", "the needle, two days ago", 48),
    claude("q", "user", "Where is the\n  NEEDLE now?", 2),
    claude("a", "assistant", "No such thing.", 1),
    {
      type: "assistant",
      uuid: "tool",
      timestamp: ago(1),
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t", name: "Bash", input: { c: "haystack" } },
        ],
      },
    },
  ]);
  await save(claudePath("private"), [claude("p", "user", "needle", 1)]);
  await save(claudePath("mine"), [claude("m", "user", "find needle", 1)]);
  await save(
    join(
      root,
      "store/brain",
      AGY,
      ".system_generated/logs/transcript_full.jsonl",
    ),
    [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: ago(3),
        content: "<USER_REQUEST>\nsew with a needle\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: ago(3),
        content: "Threaded the needle.",
      },
    ],
  );
  await mkdir(join(root, "store/conversations"), { recursive: true });
  const row = (
    id: string,
    hours: number,
    extra: Partial<ApiSession> = {},
  ): ApiSession => ({
    id,
    projectId: "open",
    provider: "claude",
    title: null,
    updatedAt: ago(hours),
    state: "not-running",
    ...extra,
  });
  const rows = [
    row("agy", 3, { provider: "antigravity" }),
    row("recent", 1),
    row("private", 1.5, { projectId: "closed" }),
    row("mine", 0.5),
    row("titled", 4, { provider: "opencode", title: "Needle exchange" }),
    row("stale", 30, { title: "needle" }),
  ];
  const sources = {
    sessions: async () => ({
      items: rows,
      catalog: { complete: true, refreshing: false },
    }),
    sessionSearch: {
      open: async (id: string) =>
        id === "titled"
          ? undefined
          : (options: Parameters<typeof readIssueTextBatch>[2]) =>
              id === "agy"
                ? readAntigravitySearchText(
                    join(root, "store/conversations"),
                    AGY,
                    options,
                  )
                : readIssueTextBatch(
                    "claude",
                    [{ path: claudePath(id) }],
                    options,
                  ),
      files: (_family, since, signal) =>
        listTranscriptFiles(
          [
            { family: "claude", path: join(root, "claude") },
            { family: "antigravity", path: join(root, "store/brain") },
            { family: "codex", path: join(root, "absent") },
          ],
          since,
          signal,
        ),
      searchFile: searchTranscriptFile,
      sessionIdOf: ({ nativeId }) => (nativeId === AGY ? "agy" : undefined),
    },
  } as Partial<CoreApiSources> as CoreApiSources;
  const api = new CoreApi("A", sources);
  const search = (
    query: NonNullable<ApiReadInput["query"]>,
    caller: ApiPrincipal = SUPERUSER,
    launch?: ApiReadInput["launch"],
  ) =>
    api.read("searchSessions", caller, {
      query,
      launch,
    }) as Promise<ApiSessionSearch>;
  return Object.assign(search, { rows });
}

const ids = ({ items }: ApiSessionSearch) => items.map((i) => i.sessionId);

it("finds recent titles and visible messages of every readable provider, newest session first", async () => {
  const search = await fixture();
  const found = await search({ q: "the needle" });
  // "the\n  NEEDLE" matches; the same words two days ago are out of range.
  expect(ids(found)).toEqual(["recent", "agy"]);
  expect(found.items[0]!.matches).toMatchObject([
    { field: "user", messageId: "q" },
  ]);
  expect(found.items[1]!.matches).toMatchObject([
    { field: "assistant", messageId: `${AGY}:step-1:text` },
  ]);

  const all = await search({ q: "needle" });
  expect(ids(all)).toEqual(["mine", "recent", "private", "agy", "titled"]);
  expect(all.items.at(-1)).toMatchObject({
    matches: [{ field: "title", preview: "Needle exchange" }],
  });
  expect(all.coverage).toEqual({
    searched: 5,
    candidates: 5,
    titleOnly: ["opencode"],
    unread: [],
  });
  // Tool calls are not what anyone wrote.
  expect(ids(await search({ q: "haystack" }))).toEqual([]);
});

it("narrows by time, provider, project and author, and leaves out the caller", async () => {
  const search = await fixture();
  expect(
    (await search({ q: "needle", since: ago(72) })).items.find(
      (item) => item.sessionId === "recent",
    ),
  ).toMatchObject({ matchCount: 2 });
  expect(ids(await search({ q: "needle", before: ago(2.5) }))).toEqual([
    "agy",
    "titled",
  ]);
  expect(ids(await search({ q: "needle", provider: "antigravity" }))).toEqual([
    "agy",
  ]);
  expect(ids(await search({ q: "needle", projectId: "closed" }))).toEqual([
    "private",
  ]);
  expect(ids(await search({ q: "needle", role: "assistant" }))).toEqual([
    "agy",
  ]);
  expect(
    ids(
      await search({ q: "needle" }, SUPERUSER, {
        id: "mine",
      } as ApiReadInput["launch"]),
    ),
  ).not.toContain("mine");
  await expect(search({ q: " " })).rejects.toMatchObject({ status: 400 });
  await expect(
    search({ q: "needle", since: ago(1), before: ago(2) }),
  ).rejects.toMatchObject({ status: 400 });
});

it("pages through every session once while an earlier one keeps changing", async () => {
  const search = await fixture();
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await search({ q: "needle", limit: "2", cursor });
    seen.push(...ids(page));
    // Without a place to hold on to, this shifts a session onto the next page
    // again, or a new one in front.
    search.rows.push({
      ...search.rows[0]!,
      id: `new-${seen.length}`,
      updatedAt: new Date(NOW + seen.length).toISOString(),
      provider: "opencode",
    });
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(seen).toEqual(["mine", "recent", "private", "agy", "titled"]);
});

it("reports a session it could not read and goes on", async () => {
  const search = await fixture();
  await rm(claudePath("recent"));
  const found = await search({ q: "needle" });
  expect(found.coverage.unread).toEqual(["recent"]);
  expect(ids(found)).toContain("agy");
});

it("shows a limited user only their projects, and never raw transcripts", async () => {
  const search = await fixture();
  const limited: ApiPrincipal = {
    kind: "limited",
    username: "guest",
    grants: { ...EMPTY_LIMITED_USER_GRANTS, viewProjects: ["closed"] },
  } as ApiPrincipal;
  expect(ids(await search({ q: "needle" }, limited))).toEqual(["private"]);
  await expect(
    search({ q: "needle", raw: "true" }, limited),
  ).rejects.toMatchObject({ status: 403 });
});

it("searches the files themselves with raw, whatever the catalog says", async () => {
  const search = await fixture();
  // No catalog row names this one, and its tool call holds the text.
  const unlisted = await save(claudePath("unlisted"), [
    {
      type: "assistant",
      timestamp: ago(1),
      message: { content: [{ type: "tool_use", input: { c: 'say "hey"' } }] },
    },
  ]);
  const old = await save(claudePath("untouched"), [{ text: 'say "hey"' }]);
  await utimes(old, NOW / 1000 - 200_000, NOW / 1000 - 200_000);
  const found = await search({
    q: 'say "hey"'.replaceAll('"', '\\"'),
    raw: "true",
  });
  expect(found.items).toMatchObject([
    {
      sessionId: "unlisted",
      file: unlisted,
      matches: [{ field: "raw", line: 1 }],
    },
  ]);
  expect(found.catalog).toBeUndefined();
  expect(ids(await search({ q: "threaded", raw: "true" }))).toEqual(["agy"]);
  await expect(
    search({ q: "needle", raw: "true", projectId: "open" }),
  ).rejects.toMatchObject({ status: 400 });
});
