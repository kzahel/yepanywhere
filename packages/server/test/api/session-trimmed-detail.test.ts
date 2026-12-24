import { appendFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageHydration } from "../../../client/src/lib/sessionDetail/messageHydration.js";
import {
  createInitialSessionDetailState,
  reduceSessionDetailActions,
} from "../../../client/src/lib/sessionDetail/transcriptReducer.js";
import { applyRecentProjectPathLinks } from "../../../client/src/lib/recentProjectPathLinks.js";
import { conversationViews } from "../../../client/test/utils/conversationBodyTrimParity.js";
import type { AppResult } from "../../src/app.js";
import { highlightWorker } from "../../src/highlighting/highlight-worker-host.js";
import { ToolResultMediaStore } from "../../src/media/ToolResultMediaStore.js";
import {
  drainServerRequests,
  fenceServerWritesForRestart,
} from "../../src/server-restart-control.js";
import { SessionIndexService } from "../../src/indexes/SessionIndexService.js";
import type { SessionMetadataService } from "../../src/metadata/index.js";
import { getProjectPathIndex } from "../../src/projects/projectPathIndex.js";
import { HYDRATION_BUDGET } from "../../src/routes/session-hydration-routes.js";
import { PiSessionReader } from "../../src/sessions/pi-reader.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { convertItemToSDKMessages } from "../../src/sdk/providers/codex-item-conversion.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import type { Message } from "../../src/supervisor/types.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import { createApp } from "../setup/create-app.js";
import { ScriptedClaudeProvider } from "../support/scripted-provider.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
  seedLegacyExecutor,
} from "../utils/session-metadata-database.js";
import {
  claudeFixtureFile,
  longBody,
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

const post = (body: unknown, signal?: AbortSignal) =>
  instance.app.request(`${url}/messages/hydrate`, {
    method: "POST",
    headers: HEADERS,
    body: typeof body === "string" ? body : JSON.stringify(body),
    signal,
  });
interface Hydrated {
  messages: Row[];
  missingIds: string[];
  searchLimitReached?: boolean;
}
async function hydrate(messageIds: string[]) {
  const response = await post({ messageIds });
  expect(response.status).toBe(200);
  return (await response.json()) as Hydrated;
}

/**
 * Continue the Claude fixture, a minute per row like the rest of it; a row is
 * `[uuid, type, content, fields]`.
 */
async function appendClaude(
  parentUuid: string,
  rows: [string, "user" | "assistant" | "compact", unknown, object?][],
): Promise<void> {
  let parent = parentUuid;
  const lines = rows.map(([uuid, type, content, fields], index) => {
    const line = {
      uuid,
      parentUuid: type === "compact" ? null : parent,
      cwd: stores.projectPath,
      sessionId: TRIM_FIXTURE_IDS.claude,
      timestamp: new Date(Date.UTC(2026, 11, 2, 0, index)).toISOString(),
      ...(type === "compact"
        ? {
            type: "system",
            subtype: "compact_boundary",
            logicalParentUuid: parent,
            content: "Conversation compacted",
          }
        : { type, message: { role: type, content } }),
      ...fields,
    };
    parent = uuid;
    return `${JSON.stringify(line)}\n`;
  });
  await appendFile(claudeFixtureFile(stores), lines.join(""));
}
const editCall = (id: string) => ({
  type: "tool_use",
  id,
  name: "Edit",
  input: {
    file_path: sourceFile(4),
    old_string: longBody(4),
    new_string: longBody(4, 121),
  },
});
const editResult = (id: string) => [
  { type: "tool_result", tool_use_id: id, content: "Updated." },
];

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
    expect(await hydrate([...rows.map(idOf), "never-existed"])).toEqual({
      messages: rows,
      missingIds: ["never-existed"],
    });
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

it("shows a replayed Codex command once when its saved copy came trimmed", async () => {
  await open("codex");
  const second = (value: number) =>
    new Date(Date.UTC(2026, 11, 2) + value * 1000).toISOString();
  const internal_chat_message_metadata_passthrough = { turn_id: "turn-late" };
  const item = (at: number, payload: object) => ({
    type: "response_item",
    timestamp: second(at),
    payload: { ...payload, internal_chat_message_metadata_passthrough },
  });
  const saved = (id: string, cmd: string, from: number, to: number) => [
    item(from, {
      type: "function_call",
      name: "exec_command",
      call_id: id,
      arguments: JSON.stringify({ cmd, workdir: stores.projectPath }),
    }),
    item(to, {
      type: "function_call_output",
      call_id: id,
      output: `Chunk ID: a1\nWall time: 5 seconds\nProcess exited with code 0\nOutput:\n${longBody(9)}`,
    }),
  ];
  const says = (id: string, at: number) =>
    item(at, {
      type: "message",
      role: "assistant",
      id,
      content: [{ type: "output_text", text: id }],
    });
  // Long enough that trimming cuts the command as well as its output.
  const script = `make check && ${Array.from({ length: 200 }, (_, n) => `make part-${n}`).join(" && ")}`;
  const rows = [
    ...saved("call_before", script, 40, 45),
    // It ended 25 s before the view and its stream opened, at 100 s.
    ...saved("call_late", script, 70, 75),
    says("working", 105),
    says("edge", 109),
    ...saved("call_recent", "make last", 150, 155),
    // The turn goes on until the read is answered, 130 s after that.
    says("newest", 230),
  ];
  await appendFile(
    join(
      stores.codex,
      `rollout-2026-12-01T00-00-00-${TRIM_FIXTURE_IDS.codex}.jsonl`,
    ),
    rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
  );

  const loaded = await detail("?view=conversation");
  const lost = trimmedIds(loaded.messages);
  expect(lost).toEqual(
    expect.arrayContaining(["call_before-result", "call_late-result"]),
  );
  expect(lost).not.toContain("call_recent-result");
  const rowsOf = (messages: readonly object[], id: string) =>
    JSON.stringify(messages.filter((row) => idOf(row as Row) === id));
  expect(rowsOf(loaded.messages, "call_late")).not.toContain("part-199");

  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(second(75.2)) });
  const replay = convertItemToSDKMessages(
    {
      id: "exec-late",
      type: "command_execution",
      command: `/bin/zsh -lc '${script}'`,
      cwd: stores.projectPath,
      aggregated_output: longBody(9),
      exit_code: 0,
      durationMs: 5000,
      status: "completed",
    },
    TRIM_FIXTURE_IDS.codex,
    "turn-late",
    "item/completed",
  ).map((row) => ({ ...row, isReplay: true }));
  vi.useRealTimers();
  expect(replay.map((row) => row.uuid)).toEqual([
    "exec-late",
    "exec-late-result",
  ]);

  const { messages } = reduceSessionDetailActions(
    [
      { type: "loadPersistedTranscript", ...(loaded as object) } as never,
      ...replay.map(
        (message) =>
          ({
            type: "applyStreamMessage",
            message,
            fromBufferedReplay: true,
          }) as never,
      ),
    ],
    createInitialSessionDetailState(),
  );
  expect(messages.map((row) => idOf(row as Row))).toEqual(
    loaded.messages.map(idOf),
  );
  expect(trimmedIds(messages as Row[])).toEqual(
    lost.filter((id) => !id.startsWith("call_late")),
  );
  expect(rowsOf(messages, "call_late")).toContain("part-199");
  expect(rowsOf(messages, "call_late-result")).toContain("segment 9 line 100");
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
    ]) {
      const asked = await request(`${query}&view=conversation`);
      const text = await asked.text();
      expect(text, query).toBe(await (await request(query)).text());
      expect(text, query).not.toContain("_bodyTrimmed");
      expect(JSON.parse(text), query).not.toHaveProperty("view");
      expect(asked.headers.get("Server-Timing"), query).not.toContain("trim");
    }
  });

  it("cites a source that followed a large image in the same result", async () => {
    await open("claude");
    // Longer than the text one message may be searched for citations.
    const data = Buffer.alloc(3.3 * 1024 * 1024, 7).toString("base64");
    const image = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data },
    };
    const page = `Later notes (https://example.com/later)\n\u3010turn9search0\u3011\n`;
    await appendClaude("reply-4", [
      ["ask-later", "user", "And later?"],
      [
        "look-use",
        "assistant",
        [{ type: "tool_use", id: "look", name: "WebFetch", input: {} }],
      ],
      [
        "look-result",
        "user",
        [
          {
            type: "tool_result",
            tool_use_id: "look",
            content: [image, { type: "text", text: page }],
          },
        ],
      ],
      [
        "later",
        "assistant",
        [
          {
            type: "text",
            text: "Later.\uE200cite\uE202turn9search0\uE201",
          },
          editCall("later-edit"),
        ],
      ],
      ["later-result", "user", editResult("later-edit")],
      // The live edge, which is never trimmed, ends before these.
      ["ask-more", "user", "And more?"],
      ["idle", "assistant", "No."],
      ["thanks", "user", "Thanks"],
    ]);
    const later = (rows: Row[]) => rows.find((row) => row.uuid === "later")!;
    const prose = (row: Row) =>
      (row.message!.content as { type: string }[]).find(
        (block) => block.type === "text",
      );
    const full = later((await detail()).messages);
    expect(JSON.stringify(prose(full))).toContain("https://example.com/later");
    const trimmed = later((await detail("?view=conversation")).messages);
    expect(trimmed._bodyTrimmed).toBe(true);
    expect(prose(trimmed)).toEqual(prose(full));
    expect((await hydrate(["later"])).messages).toEqual([full]);
  });

  it("links an older page's filename again once that page is hydrated", async () => {
    await open("claude");
    // Only the oldest page's command output says where this file is.
    await appendClaude("reply-4", [
      ["ask-old", "user", "And the first one?"],
      ["old-name", "assistant", [{ type: "text", text: "In unnamed-0.ts." }]],
    ]);
    const history = async (query: string) =>
      (await pages(query)).toReversed().flatMap((page) => page.messages);
    const linked = (rows: Row[]) =>
      JSON.stringify(proseLinks(rows, "claude")).includes(unnamedFile(0));
    const trimmed = await history("&view=conversation");
    expect(linked(await history(""))).toBe(true);
    // Accepted: gaps/project-path-basename-alias-pagination-seam.md.
    expect(linked(trimmed)).toBe(false);
    const bodies = new Map(
      (await hydrate(["bash-0-result"])).messages.map((row) => [
        idOf(row),
        row,
      ]),
    );
    expect(linked(trimmed.map((row) => bodies.get(idOf(row)) ?? row))).toBe(
      true,
    );
  });

  it("reports messages a rewind removed as missing", async () => {
    await open("pi");
    const before = trimmedIds((await detail("?view=conversation")).messages);
    // Pi branches in place: the new prompt follows an earlier row, and what
    // came after that row is no longer part of the conversation.
    await appendFile(
      join(stores.pi, "--project--", `session_${TRIM_FIXTURE_IDS.pi}.jsonl`),
      `${JSON.stringify({
        type: "message",
        id: "again",
        parentId: "bash-4-result",
        timestamp: "2026-12-01T01:00:00.000Z",
        message: { role: "user", content: "Try that again" },
      })}\n`,
    );
    const left = (await detail()).messages;
    const kept = before.filter((id) => named(left, [id]).length > 0);
    expect(kept).toContain("pi-tool-result-bash-4");
    const gone = before.filter((id) => !kept.includes(id));
    expect(gone).toContain("pi-tool-result-fetch-4");
    expect(await hydrate(before)).toEqual({
      messages: named(left, kept),
      missingIds: gone,
    });
  });

  it("hydrates what a rewind in YA set aside", async () => {
    await open("claude");
    const before = trimmedIds((await detail("?view=conversation")).messages);
    const record = {
      id: "rewind",
      at: "2026-12-01T01:00:00.000Z",
      cutMessageId: "compact-4",
      cutTurnIndex: 4,
      droppedFromMessageId: "prompt-4",
      droppedThroughMessageId: "reply-4",
      droppedTurnCount: 1,
      reason: "clear" as const,
    };
    await metadata.addRewindRecord(TRIM_FIXTURE_IDS.claude, record, {
      recordId: record.id,
      cutMessageId: record.cutMessageId,
    });
    await appendClaude("compact-4", [["again", "user", "Try that again"]]);
    const full = (await detail()).messages;
    const trimmed = (await detail("?view=conversation")).messages;
    expect(trimmed.map(idOf)).toEqual(full.map(idOf));
    const aside = named(full, before).filter((row) => row.rewoundGroupId);
    expect(aside.map(idOf)).toContain("edit-4-use");
    // Rows loaded before the rewind are the same rows now, in a group.
    expect(await hydrate(before)).toEqual({
      messages: named(full, before),
      missingIds: [],
    });
  });

  it("finds messages while the session grows between page reads", async () => {
    await open("claude");
    const newest = await detail("?view=conversation");
    const oldest = (await pages("&view=conversation")).at(-1)!;
    const grow = (n: number, parent: string) =>
      appendClaude(parent, [
        [`grown-compact-${n}`, "compact", ""],
        [`grown-${n}`, "assistant", [editCall(`grown-edit-${n}`)]],
        [`grown-${n}-result`, "user", editResult(`grown-edit-${n}`)],
      ]);
    await grow(0, "reply-4");
    // The cursor the reader was given before the session grew.
    const older = await detail(
      `?tailCompactions=2&view=conversation&beforeMessageId=${newest.pagination!.truncatedBeforeMessageId}`,
    );
    const ids = [newest, older, oldest].flatMap((page) =>
      trimmedIds(page.messages),
    );
    const getSession = ClaudeSessionReader.prototype.getSession;
    let reads = 0;
    vi.spyOn(ClaudeSessionReader.prototype, "getSession").mockImplementation(
      async function (this: ClaudeSessionReader, ...args) {
        const loaded = await getSession.apply(this, args);
        reads += 1;
        if (reads < 3) await grow(reads, `grown-${reads - 1}-result`);
        return loaded;
      },
    );
    const hydrated = await hydrate(ids);
    expect(reads).toBe(3);
    const rows = (await pages(""))
      .toReversed()
      .flatMap((page) => page.messages);
    expect(hydrated).toEqual({ messages: named(rows, ids), missingIds: [] });
  });

  describe("hydration limits", () => {
    const budget = { ...HYDRATION_BUDGET };
    afterEach(() => {
      Object.assign(HYDRATION_BUDGET, budget);
    });

    /** The loading layer a mounted session uses, over real responses. */
    function clientHydration(rows: Row[]) {
      const reloads = vi.fn();
      const requests = vi.fn(async (ids: readonly string[]) => {
        const response = await post({ messageIds: ids });
        if (!response.ok)
          throw Object.assign(new Error("API"), { status: response.status });
        return (await response.json()) as Hydrated;
      });
      return {
        reloads,
        requests,
        hydration: new MessageHydration({
          window: () => new AbortController().signal,
          pendingFullReload: () => undefined,
          readMessages: () => rows as never,
          mayRequest: () => true,
          request: requests as never,
          apply: () => {},
          reloadInFull: reloads,
        }),
      };
    }

    it.each([
      ["pages", 1],
      ["rows", 1],
      ["characters", 5_000],
    ] as const)(
      "says when its %s ended the search, and the client reloads once",
      async (limit, value) => {
        await open("claude");
        const trimmed = (await pages("&view=conversation"))
          .toReversed()
          .flatMap((page) => page.messages);
        const ids = trimmedIds(trimmed);
        const recent = ["bash-4-use"];
        const full = (await detail()).messages;
        HYDRATION_BUDGET[limit] = value;
        // The newest page is always searched, whatever its size.
        expect(await hydrate(recent)).toEqual({
          messages: named(full, recent),
          missingIds: [],
        });
        const partial = await hydrate(ids);
        expect(partial.searchLimitReached).toBe(true);
        expect(partial.messages).toEqual(
          limit === "characters"
            ? []
            : full.filter((row) => ids.includes(idOf(row))),
        );
        expect(partial.missingIds).toEqual(
          ids.filter((id) => !named(partial.messages, [id]).length),
        );
        const client = clientHydration(trimmed);
        expect(await client.hydration.hydrate(ids)).toBe(false);
        expect(client.requests).toHaveBeenCalledTimes(1);
        expect(client.reloads).toHaveBeenCalledTimes(1);
        // The reloaded window has nothing left to ask for.
        const reloaded = clientHydration(full);
        expect(await reloaded.hydration.hydrateLoaded()).toBe(true);
        expect(reloaded.requests).not.toHaveBeenCalled();
      },
    );

    it("searches an older page only within the rows that are left", async () => {
      await open("claude");
      const [newest, older] = await pages("");
      const [recent, old] = ["bash-4-use", "bash-1-use"];
      expect(named(older!.messages, [old!])).toHaveLength(1);
      HYDRATION_BUDGET.rows = newest!.messages.length + 1;
      expect(await hydrate([recent!, old!])).toEqual({
        messages: named(newest!.messages, [recent!]),
        missingIds: [old],
        searchLimitReached: true,
      });
    });

    it("does not call a message gone when Pi branches between two reads", async () => {
      await open("pi");
      const trimmed = (await pages("&view=conversation"))
        .toReversed()
        .flatMap((page) => page.messages);
      const wanted = "pi-tool-result-bash-0";
      const getSession = PiSessionReader.prototype.getSession;
      const branch = JSON.stringify({
        type: "message",
        id: "again",
        parentId: "bash-1-result",
        timestamp: "2026-12-01T01:00:00.000Z",
        message: { role: "user", content: "Try that again" },
      });
      const read = vi
        .spyOn(PiSessionReader.prototype, "getSession")
        .mockImplementationOnce(async function (
          this: PiSessionReader,
          ...args
        ) {
          const loaded = await getSession.apply(this, args);
          await appendFile(
            join(
              stores.pi,
              "--project--",
              `session_${TRIM_FIXTURE_IDS.pi}.jsonl`,
            ),
            `${branch}\n`,
          );
          return loaded;
        });
      const client = clientHydration(trimmed);
      expect(await client.hydration.hydrate([wanted])).toBe(false);
      expect(await client.requests.mock.results[0]!.value).toEqual({
        messages: [],
        missingIds: [wanted],
        searchLimitReached: true,
      });
      expect(read).toHaveBeenCalledTimes(2);
      expect(client.requests).toHaveBeenCalledTimes(1);
      expect(client.reloads).toHaveBeenCalledTimes(1);
      const left = (await detail("?fullHistory=1")).messages;
      expect(await hydrate([wanted])).toEqual({
        messages: named(left, [wanted]),
        missingIds: [],
      });
      expect(named(left, [wanted])).toHaveLength(1);
    });

    it("captures and renders nothing more once its client has left", async () => {
      await open("claude");
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const store = ToolResultMediaStore.prototype;
      const original = store.capture;
      const capture = vi
        .spyOn(store, "capture")
        .mockImplementation(async function (
          this: ToolResultMediaStore,
          ...args
        ) {
          started.resolve();
          await gate.promise;
          return original.apply(this, args);
        });
      const highlight = vi.spyOn(highlightWorker, "highlight");
      const leaving = new AbortController();
      let settled = false;
      const response = Promise.resolve(
        post(
          { messageIds: ["image-3-result", "image-4-result", "edit-4-use"] },
          leaving.signal,
        ),
      ).finally(() => {
        settled = true;
      });
      await started.promise;
      leaving.abort();
      await new Promise(setImmediate);
      // The slot stays taken until the capture under way has ended.
      expect(settled).toBe(false);
      gate.resolve();
      expect((await response).status).toBe(499);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(highlight).not.toHaveBeenCalled();
    });

    it("does not hold up a safe restart", async () => {
      await open("claude");
      const getSession = ClaudeSessionReader.prototype.getSession;
      const gate = Promise.withResolvers<void>();
      const read = vi
        .spyOn(ClaudeSessionReader.prototype, "getSession")
        .mockImplementation(async function (
          this: ClaudeSessionReader,
          ...args
        ) {
          await gate.promise;
          return getSession.apply(this, args);
        });
      const response = hydrate(["edit-4-use"]);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      const release = fenceServerWritesForRestart();
      try {
        expect(release).toBeTypeOf("function");
        expect(await drainServerRequests()).toBe(true);
      } finally {
        release?.();
        gate.resolve();
      }
      expect((await response).messages).toHaveLength(1);
    });

    it("searches for two requests at a time and refuses a long queue", async () => {
      await open("claude");
      const trimmed = (await detail("?view=conversation")).messages;
      const getSession = ClaudeSessionReader.prototype.getSession;
      const gate = Promise.withResolvers<void>();
      const read = vi
        .spyOn(ClaudeSessionReader.prototype, "getSession")
        .mockImplementation(async function (
          this: ClaudeSessionReader,
          ...args
        ) {
          await gate.promise;
          return getSession.apply(this, args);
        });
      const highlight = vi.spyOn(highlightWorker, "highlight");
      const ask = (signal?: AbortSignal) =>
        post({ messageIds: ["edit-4-use"] }, signal);
      const leaving = new AbortController();
      const running = [ask(leaving.signal), ask()];
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      const quitting = new AbortController();
      const waiting = [
        ask(quitting.signal),
        ...Array.from({ length: 6 }, () => ask()),
      ];
      await vi.waitFor(async () => expect((await ask()).status).toBe(429));

      const client = clientHydration(trimmed);
      expect(await client.hydration.hydrate(["edit-4-use"])).toBe(false);
      expect(client.requests).toHaveBeenCalledTimes(1);
      expect(client.reloads).not.toHaveBeenCalled();
      expect(client.hydration.statusOf(["edit-4-use"])).toBe("error");

      // One that leaves the queue makes room and never reads.
      quitting.abort();
      expect((await waiting[0]!).status).toBe(499);
      waiting.push(ask());
      expect(read).toHaveBeenCalledTimes(2);
      // One that leaves during its read copies and renders nothing.
      leaving.abort();
      gate.resolve();
      expect((await running[0]!).status).toBe(499);
      const answered = await Promise.all([running[1]!, ...waiting.slice(1)]);
      expect(answered.map((response) => response.status)).toEqual(
        answered.map(() => 200),
      );
      expect(read).toHaveBeenCalledTimes(9);
      expect(highlight.mock.calls.length).toBeLessThanOrEqual(
        answered.length * 2,
      );
      expect((await ask(AbortSignal.abort())).status).toBe(499);
      expect(read).toHaveBeenCalledTimes(9);
    });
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
    await seedLegacyExecutor(metadata, id, "old-host");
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
