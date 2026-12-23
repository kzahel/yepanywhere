import { appendFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyRecentProjectPathLinks } from "../../../client/src/lib/recentProjectPathLinks.js";
import { conversationViews } from "../../../client/test/utils/conversationBodyTrimParity.js";
import type { AppResult } from "../../src/app.js";
import { highlightWorker } from "../../src/highlighting/highlight-worker-host.js";
import { SessionIndexService } from "../../src/indexes/SessionIndexService.js";
import type { SessionMetadataService } from "../../src/metadata/index.js";
import { getProjectPathIndex } from "../../src/projects/projectPathIndex.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import type { Message } from "../../src/supervisor/types.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import { createApp } from "../setup/create-app.js";
import { ScriptedClaudeProvider } from "../support/scripted-provider.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";
import {
  pngData,
  SEGMENTS,
  sourceFile,
  TRIM_FIXTURE_IDS,
  type TrimFixtureProvider,
  type TrimFixtureStores,
  trimFixtureStores,
  unnamedFile,
  writeTrimFixture,
} from "../utils/trimmed-session-fixtures.js";

type Row = Message & { _bodyTrimmed?: true; toolResultMedia?: unknown[] };
interface Detail {
  view?: string;
  messages: Row[];
  pagination?: { hasOlderMessages: boolean; truncatedBeforeMessageId?: string };
}

const HEADERS = {
  "X-Yep-Anywhere": "true",
  "Content-Type": "application/json",
};
const PROVIDERS: TrimFixtureProvider[] = [
  "claude",
  "codex",
  "antigravity",
  "pi",
];

let root: string;
let stores: TrimFixtureStores;
let instance: AppResult;
let url: string;
let metadata: SessionMetadataService;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-trimmed-detail-")));
  stores = trimFixtureStores(root);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await instance?.disposeSessionReaders();
  closeTestDiscoveryDatabases();
  await rm(root, { recursive: true, force: true });
});

async function open(provider: TrimFixtureProvider): Promise<void> {
  await writeTrimFixture(provider, stores);
  const dataDir = join(root, "data");
  metadata = createTestSessionMetadataService(dataDir);
  await metadata.initialize();
  instance = createApp({
    provider: new ScriptedClaudeProvider(),
    dataDir,
    sessionMetadataService: metadata,
    // Codex windows start from an indexed summary.
    sessionIndexService: new SessionIndexService({
      database: new DiscoverySqliteService({
        dataDir: join(root, "summaries"),
      }).getDatabase(),
      eventBus: new EventBus(),
      dataDir: join(root, "indexes"),
      projectsDir: stores.claude,
    }),
    projectsDir: stores.claude,
    codexSessionsDir: stores.codex,
    piSessionsDir: stores.pi,
    antigravitySessionsDir: stores.antigravity,
  });
  url = `/api/projects/${toUrlProjectId(stores.projectPath)}/sessions/${TRIM_FIXTURE_IDS[provider]}`;
}

async function request(query = ""): Promise<Response> {
  const response = await instance.app.request(`${url}${query}`, {
    headers: HEADERS,
  });
  expect(response.status).toBe(200);
  return response;
}
const detail = async (query = "") =>
  (await (await request(query)).json()) as Detail;

const post = (body: unknown) =>
  instance.app.request(`${url}/messages/hydrate`, {
    method: "POST",
    headers: HEADERS,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
async function hydrate(messageIds: string[]) {
  const response = await post({ messageIds });
  expect(response.status).toBe(200);
  return (await response.json()) as { messages: Row[]; missingIds: string[] };
}

const idOf = (row: Row) => String(row.uuid ?? row.id);
const trimmedIds = (rows: Row[]) =>
  rows.filter((row) => row._bodyTrimmed).map(idOf);
const named = (rows: Row[], ids: string[]) =>
  rows.filter((row) => ids.includes(idOf(row)));

/** Every page from the newest back, as a client loading older history asks. */
async function pages(query: string): Promise<Detail[]> {
  const loaded = [await detail(`?tailCompactions=2${query}`)];
  for (;;) {
    const { pagination } = loaded.at(-1)!;
    if (!pagination?.hasOlderMessages) return loaded;
    loaded.push(
      await detail(
        `?tailCompactions=2&beforeMessageId=${encodeURIComponent(pagination.truncatedBeforeMessageId!)}${query}`,
      ),
    );
  }
}

/** What each prose row links once the reader's client replays the window. */
function proseLinks(rows: Row[], provider: string) {
  const { items } = conversationViews(rows as never, provider);
  return applyRecentProjectPathLinks([...items]).flatMap((item) =>
    item.type === "text" || item.type === "user_prompt"
      ? [[item.id, item.projectPathLinks]]
      : [],
  );
}

describe.each(PROVIDERS)("trimmed %s session detail", (provider) => {
  it("shows the same conversation, and a complete read stays as it was", async () => {
    await open(provider);
    // The first read of a session may lack facts that later ones remember.
    await request();
    const before = await (await request()).text();
    const full = JSON.parse(before) as Detail;
    const response = await request("?view=conversation");
    const trimmed = (await response.json()) as Detail;
    const lost = trimmedIds(trimmed.messages);
    await hydrate(lost);
    // Neither request changed a message the provider's reader keeps.
    expect(await (await request()).text()).toBe(before);

    expect(full.view).toBeUndefined();
    expect(before).not.toContain("_bodyTrimmed");
    expect(trimmed.view).toBe("conversation");
    expect(response.headers.get("Server-Timing")).toMatch(
      /ya-trim;dur=[\d.]+;desc="trimmed=\d+"/,
    );
    expect(trimmed.messages.map(idOf)).toEqual(full.messages.map(idOf));
    expect(lost.length).toBeGreaterThan(4);
    // Whatever was not trimmed is byte for byte what a complete read sends.
    expect(trimmed.messages.filter((row) => !row._bodyTrimmed)).toEqual(
      full.messages.filter((row) => !lost.includes(idOf(row))),
    );
    expect(JSON.stringify(trimmed.messages).length).toBeLessThan(
      JSON.stringify(full.messages).length / 2,
    );
    const [whole, shown] = [full, trimmed].map(({ messages }) =>
      conversationViews(messages as never, provider),
    );
    expect(shown!.views).toEqual(whole!.views);
    expect(shown!.labels).toEqual(whole!.labels);
    // Citations come from trimmed output; so do paths for bare filenames.
    for (const segment of [3, 4])
      expect(JSON.stringify(shown!.collapsed)).toContain(
        `https://example.com/release/${segment}`,
      );
    const links = proseLinks(trimmed.messages, provider);
    expect(links).toEqual(proseLinks(full.messages, provider));
    expect(JSON.stringify(links)).toContain(
      `{"filePath":"${sourceFile(4)}","text":"notes-4.ts"}`,
    );
    if (provider !== "antigravity") {
      expect(
        trimmed.messages.filter((row) => row.toolResultMedia?.length),
      ).toHaveLength(2);
      for (const segment of SEGMENTS)
        expect(JSON.stringify(trimmed)).not.toContain(pngData(segment));
    }
  });

  it("hydrates every loaded page to its complete form", async () => {
    await open(provider);
    const [full, trimmed] = [
      await pages(""),
      await pages("&view=conversation"),
    ];
    expect(trimmed.map((page) => page.view)).toEqual([
      "conversation",
      "conversation",
      "conversation",
    ]);
    expect(trimmed.map((page) => page.pagination)).toEqual(
      full.map((page) => page.pagination),
    );
    const oldest = trimmedIds(trimmed.at(-1)!.messages);
    expect(oldest.length).toBeGreaterThan(1);
    expect(await hydrate(oldest)).toEqual({
      messages: named(full.at(-1)!.messages, oldest),
      missingIds: [],
    });
    // Rows that were never trimmed can be named too, and unknown ones cannot.
    const rows = full.toReversed().flatMap((page) => page.messages);
    const all = await hydrate([...rows.map(idOf), "rewound-away"]);
    expect(all.missingIds).toEqual(["rewound-away"]);
    expect(all.messages).toEqual(rows);
  });

  it("does no rendering or file lookup for a trimmed body", async () => {
    await open(provider);
    const highlight = vi.spyOn(highlightWorker, "highlight");
    const index = await getProjectPathIndex(stores.projectPath);
    const lookups = vi.spyOn(
      Object.getPrototypeOf(index) as typeof index,
      "findExisting",
    );
    index.release();
    const lookedUp = () => lookups.mock.calls.flatMap(([paths]) => [...paths]);
    await detail("?view=conversation");
    // Only the failed edit, which stays whole, may still be rendered.
    expect(
      highlight.mock.calls.filter(
        ([code]) => !code.includes("assertion failed"),
      ),
    ).toEqual([]);
    expect(lookedUp()).toContain(sourceFile(4));
    expect(lookedUp()).not.toContain(unnamedFile(4));

    await detail();
    expect(lookedUp()).toContain(unnamedFile(4));
    if (provider === "claude" || provider === "codex")
      expect(JSON.stringify(highlight.mock.calls)).toContain(
        "segment 4 line 100",
      );
  });
});

describe("trimmed session detail requests", () => {
  it("answers in full for catch-ups, shares and any other view", async () => {
    await open("claude");
    await request();
    for (const query of [
      "?view=full",
      "?view=other",
      "?afterMessageId=think-4",
      "?afterMessageId=gone",
      "?publicShare=1&fullHistory=1",
      "?publicShare=1",
    ])
      expect(
        await (await request(`${query}&view=conversation`)).text(),
        query,
      ).toBe(await (await request(query)).text());
  });

  it("gives hydrated messages the records YA keeps for the session", async () => {
    await open("claude");
    const id = TRIM_FIXTURE_IDS.claude;
    await metadata.recordNonHumanUserTurn(id, {
      messageId: "prompt-4",
      timestamp: "2026-12-01T00:01:00.000Z",
      sourceSessionId: "sender-session",
    });
    await metadata.addLocalCommandMessage(id, {
      type: "system",
      subtype: "local_command",
      content: "/usage",
      timestamp: "2026-12-01T00:00:03.500Z",
      uuid: "receipt",
      id: "receipt",
      session_id: id,
      isSynthetic: true,
      placementAfterMessageId: "bash-0-result",
    });
    await metadata.addRecapMessage(id, {
      type: "system",
      subtype: "away_summary",
      content: "While you were away",
      timestamp: "2026-12-02T00:00:00.000Z",
      uuid: "recap",
      yaRecapSource: "ya-synthetic",
    });
    const rows = (await pages(""))
      .toReversed()
      .flatMap((page) => page.messages);
    expect(rows.map(idOf)).toEqual(
      expect.arrayContaining(["receipt", "recap"]),
    );
    expect(rows.find((row) => row.uuid === "prompt-4")).toMatchObject({
      deliveredBySession: { sessionId: "sender-session" },
    });
    expect(await hydrate(rows.map(idOf))).toEqual({
      messages: rows,
      missingIds: [],
    });
  });

  it("names who interrupted a hydrated Codex turn", async () => {
    await open("codex");
    const aborted = {
      type: "event_msg",
      timestamp: "2026-12-01T01:00:00.000Z",
      payload: {
        type: "turn_aborted",
        turn_id: "turn-9",
        reason: "interrupted",
      },
    };
    await appendFile(
      join(
        stores.codex,
        `rollout-2026-12-01T00-00-00-${TRIM_FIXTURE_IDS.codex}.jsonl`,
      ),
      `${JSON.stringify(aborted)}\n`,
    );
    const marker = (await detail()).messages.find(
      (row) => row.subtype === "turn_aborted",
    )!;
    await metadata.recordInterrupt(TRIM_FIXTURE_IDS.codex, idOf(marker), "Kit");
    const complete = (await detail()).messages.find(
      (row) => row.subtype === "turn_aborted",
    );
    expect(complete).toMatchObject({ interruptSource: "Kit" });
    expect((await hydrate([idOf(marker)])).messages).toEqual([complete]);
  });

  it("reads only the pages up to the requested messages", async () => {
    await open("claude");
    const read = vi.spyOn(ClaudeSessionReader.prototype, "getSession");
    await hydrate(["bash-4-use"]);
    expect(read).toHaveBeenCalledTimes(1);
    await hydrate(["bash-1-use", "bash-4-use"]);
    expect(read).toHaveBeenCalledTimes(3);
    for (const [, , after, options] of read.mock.calls) {
      expect(after).toBeUndefined();
      expect(options).toMatchObject({ tailCompactions: 2 });
    }
  });

  it("returns nothing of another session", async () => {
    await open("codex");
    const other = trimmedIds((await detail("?view=conversation")).messages);
    await instance.disposeSessionReaders();
    closeTestDiscoveryDatabases();
    await open("claude");
    expect(await hydrate(other)).toEqual({ messages: [], missingIds: other });
  });

  it("refuses malformed and oversized requests", async () => {
    await open("claude");
    const many = Array.from({ length: 501 }, (_, index) => `id-${index}`);
    for (const [body, status] of [
      ["{", 400],
      ["[]", 400],
      [{}, 400],
      [{ messageIds: "prompt-4" }, 400],
      [{ messageIds: [] }, 400],
      [{ messageIds: ["prompt-4", 4] }, 400],
      [{ messageIds: [""] }, 400],
      [{ messageIds: ["x".repeat(513)] }, 400],
      [{ messageIds: many }, 400],
      [{ messageIds: ["prompt-4"], padding: "x".repeat(512 * 1024) }, 413],
    ] as const)
      expect((await post(body)).status).toBe(status);
    expect((await post({ messageIds: many.slice(1) })).status).toBe(200);
    // A repeated ID is one message.
    const repeated = await hydrate(["prompt-4", "gone", "prompt-4", "gone"]);
    expect(repeated.messages.map(idOf)).toEqual(["prompt-4"]);
    expect(repeated.missingIds).toEqual(["gone"]);
  });

  it("follows the session to its project and reads retired SSH sessions", async () => {
    await open("claude");
    const id = TRIM_FIXTURE_IDS.claude;
    await metadata.setExecutor(id, "old-host");
    expect((await hydrate(["prompt-4"])).messages).toHaveLength(1);

    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const workspaceId = toUrlProjectId(workspace);
    await metadata.setWorkingProject(
      id,
      workspaceId,
      toUrlProjectId(stores.projectPath),
    );
    const moved = await post({ messageIds: ["prompt-4"] });
    expect(moved.status).toBe(307);
    expect(moved.headers.get("Location")).toBe(
      `/api/projects/${workspaceId}/sessions/${id}/messages/hydrate`,
    );
    url = `/api/projects/${workspaceId}/sessions/${id}`;
    const full = await detail();
    const lost = trimmedIds((await detail("?view=conversation")).messages);
    expect(await hydrate(lost)).toEqual({
      messages: named(full.messages, lost),
      missingIds: [],
    });

    url = `/api/projects/${workspaceId}/sessions/no-such-session`;
    expect((await post({ messageIds: ["prompt-4"] })).status).toBe(404);
  });
});
