import { createReadStream } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import {
  DEFAULT_MEDIA_GALLERY_SETTINGS,
  type MediaGalleryQuery,
  type MediaGallerySettings,
} from "@yep-anywhere/shared/media-gallery";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MediaIndexService,
  type MediaAppendBudget,
  type MediaAppendSegment,
  type MediaCatalogRow,
} from "../../src/media/MediaIndexService.js";
import { MediaIndexStore } from "../../src/media/MediaIndexStore.js";
import {
  resolveAntigravityMediaSegments,
  resolveCodexMediaSegments,
} from "../../src/media/media-gallery-runtime.js";
import { readLocatedMedia } from "../../src/media/media-index-extraction.js";
import {
  antigravityLogLines,
  projectAntigravityLog,
} from "../../src/sessions/antigravity-log-projection.js";
import { PiSessionReader } from "../../src/sessions/pi-reader.js";
import type { ProjectedCatalogRow } from "../../src/sessions/catalog-identity.js";
import * as appendSource from "../../src/sessions/transcript-append-source.js";
import * as ingestion from "../../src/sessions/transcript-ingestion.js";
import { openCacheDatabase } from "../../src/storage/cache-sqlite.js";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
const at = new Date().toISOString();
const agyId = "77777777-0000-0000-0000-000000000000";
const recent: MediaGallerySettings = {
  ...DEFAULT_MEDIA_GALLERY_SETTINGS,
  enabled: true,
  backfill: "recent",
};
const idle = { inProgress: false, indexedSessions: 0, totalSessions: 0 };
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function text(uuid: string, content: string, role = "assistant") {
  return { type: role, uuid, timestamp: at, message: { role, content } };
}

async function fixture(
  provider: "claude" | "codex" | "grok" | "antigravity" | "pi" = "claude",
  options: Pick<
    ConstructorParameters<typeof MediaIndexService>[1],
    | "batchesPerPass"
    | "maxBytesPerPass"
    | "maxDurationMsPerPass"
    | "getSettings"
  > = { getSettings: () => recent },
) {
  const dir = await mkdtemp(join(tmpdir(), "media-index-"));
  dirs.push(dir);
  const projectId = toUrlProjectId(dir);
  const conversations = join(dir, "conversations");
  const logs = join(dir, "brain", agyId, ".system_generated", "logs");
  if (provider === "antigravity") {
    await mkdir(conversations);
    await mkdir(logs, { recursive: true });
  }
  const piStore = join(dir, "--fixture--");
  if (provider === "pi") await mkdir(piStore);
  const file =
    provider === "pi"
      ? join(piStore, "t_native-session.jsonl")
      : provider === "antigravity"
        ? join(logs, "transcript_full.jsonl")
        : join(dir, provider === "grok" ? "updates.jsonl" : "session.jsonl");
  const session = {
    projectId,
    sessionId: "public-session",
    provider,
    sessionTitle: "Picture meeting",
  };
  const row: ProjectedCatalogRow = {
    ...session,
    nativeSessionId: provider === "antigravity" ? agyId : "native-session",
    catalogFamily: provider,
    storeKey: "test",
    projectPath: dir,
    projectIdentityKey: dir,
    updatedAt: at,
    fidelity: "head",
    sourceVersion: "v1",
    location: {
      kind: "file",
      path:
        provider === "antigravity"
          ? join(conversations, `${agyId}.db`)
          : provider === "grok"
            ? join(dir, "summary.json")
            : file,
    },
  };
  let current: MediaCatalogRow = { ...session, source: row };
  let generation = 1;
  const otherRows: (readonly [string, MediaCatalogRow])[] = [];
  const database = openCacheDatabase({ dataDir: dir });
  const store = new MediaIndexStore(database);
  const segments = vi.fn(
    async (
      source: ProjectedCatalogRow,
      signal: AbortSignal,
      _budget: MediaAppendBudget,
    ): Promise<MediaAppendSegment[] | undefined> =>
      provider === "antigravity"
        ? resolveAntigravityMediaSegments(source, signal)
        : [{ path: file }],
  );
  const index = new MediaIndexService(store, {
    changes: async (mark) => ({
      mark: { catalogEpoch: "test", catalogGeneration: generation },
      full: !mark,
      rows:
        mark?.catalogGeneration === generation
          ? []
          : [["key", current], ...otherRows],
      removed: [],
    }),
    ...options,
    discovering: () => false,
    live: () => [session],
    segments,
  });
  return {
    dir,
    file,
    store,
    index,
    segments,
    session,
    database,
    row,
    list: (query: MediaGalleryQuery = {}) =>
      index.list(query, () => true, undefined, new AbortController().signal),
    addRow: (row: ProjectedCatalogRow) => {
      otherRows.push([
        row.sessionId,
        { ...row, provider: row.provider ?? row.catalogFamily, source: row },
      ]);
      generation++;
    },
    publish: (overrides?: Partial<ProjectedCatalogRow>) => {
      current = {
        ...session,
        source: { ...row, ...overrides, sourceVersion: `v${++generation}` },
      };
    },
    async complete(query: MediaGalleryQuery = {}) {
      return vi.waitFor(async () => {
        const page = await index.list(
          query,
          () => true,
          undefined,
          new AbortController().signal,
        );
        expect(page.indexing.inProgress).toBe(false);
        return page;
      });
    },
    async [Symbol.asyncDispose]() {
      await index.close();
      database.close();
    },
  };
}

describe("MediaIndexService", () => {
  it("does no gallery work by default, even when live messages and sources exist", async () => {
    await using fx = await fixture("claude", {});
    const writeLive = vi.spyOn(fx.store, "writeLive");
    const list = vi.spyOn(fx.store, "list");
    const message = {
      get uuid(): string {
        throw new Error("parsed while disabled");
      },
    };
    fx.index.observe({}, fx.session, message);
    expect(await fx.list()).toEqual({
      items: [],
      nextCursor: null,
      indexing: idle,
    });
    expect(writeLive).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(fx.segments).not.toHaveBeenCalled();
    expect(fx.store.checkpoints().size).toBe(0);
  });

  it("indexes live turns without reading historical sources when backfill is off", async () => {
    await using fx = await fixture("claude", {
      getSettings: () => ({ ...DEFAULT_MEDIA_GALLERY_SETTINGS, enabled: true }),
    });
    const read = vi.spyOn(appendSource, "readAppendSourceBatch");
    await writeFile(
      fx.file,
      JSON.stringify(text("old", "[old](history.png)")) + "\n",
    );
    fx.index.observe({}, fx.session, text("live", "[live](latest.png)"));
    const page = await fx.list();
    expect(page.indexing).toEqual(idle);
    expect(page.items).toMatchObject([{ messageId: "live", label: "live" }]);
    expect(fx.segments).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(fx.store.checkpoints().size).toBe(0);
  });

  it("counts and reads only sources within recentDays, falling back to creation time", async () => {
    await using fx = await fixture("claude", {
      getSettings: () => ({ ...recent, recentDays: 2 }),
    });
    const now = Date.parse(at);
    const threeDaysAgo = new Date(now - 3 * 86_400_000).toISOString();
    const yesterday = new Date(now - 86_400_000).toISOString();
    fx.publish({ updatedAt: threeDaysAgo, createdAt: yesterday });
    expect((await fx.list()).indexing).toEqual(idle);
    expect(fx.segments).not.toHaveBeenCalled();

    await writeFile(
      fx.file,
      JSON.stringify(text("recent", "[image](recent.png)")) + "\n",
    );
    fx.publish({ updatedAt: "unknown", createdAt: yesterday });
    const page = await fx.complete();
    expect(page.indexing).toEqual({
      inProgress: false,
      indexedSessions: 1,
      totalSessions: 1,
    });
    expect(page.items).toMatchObject([{ messageId: "recent" }]);
    expect(fx.segments).toHaveBeenCalledTimes(1);
  });

  it("shares a hard byte budget across all append reads in one pass", async () => {
    const maxBytesPerPass = 128 * 1024;
    await using fx = await fixture("claude", {
      getSettings: () => recent,
      maxBytesPerPass,
      maxDurationMsPerPass: 60_000,
    });
    const read = vi.spyOn(appendSource, "readAppendSourceBatch");
    const writeBatch = vi.spyOn(fx.store, "writeBatch");
    const line =
      JSON.stringify({ type: "system", data: " ".repeat(400) }) + "\n";
    await writeFile(fx.file, line.repeat(2048));

    expect((await fx.list()).indexing.inProgress).toBe(true);
    await vi.waitFor(() => expect(writeBatch).toHaveBeenCalledTimes(2));
    await yieldToEventLoop();
    expect(read).toHaveBeenCalledTimes(2);
    const batches = await Promise.all(
      read.mock.results.map(({ value }) => value),
    );
    const bytes = batches.reduce((total, batch) => total + batch.bytesRead, 0);
    expect(bytes).toBeGreaterThan(64 * 1024);
    expect(bytes).toBeLessThanOrEqual(maxBytesPerPass);
    expect(fx.store.checkpoints().get(fx.session.sessionId)?.done).toBe(false);
  });

  it("limits a pass to eight batches by default and resumes on later demand", async () => {
    await using fx = await fixture("claude", {
      getSettings: () => recent,
      maxDurationMsPerPass: 60_000,
    });
    const writeBatch = vi.spyOn(fx.store, "writeBatch");
    await writeFile(fx.file, '{"type":"system"}\n'.repeat(9 * 128));
    await fx.list();
    await vi.waitFor(() => expect(writeBatch).toHaveBeenCalledTimes(8));
    await yieldToEventLoop();
    expect(writeBatch).toHaveBeenCalledTimes(8);
    expect(fx.store.checkpoints().get(fx.session.sessionId)?.done).toBe(false);
    await fx.complete();
    expect(writeBatch).toHaveBeenCalledTimes(9);
  });

  it("passes the time remaining after segment resolution and stops at the deadline", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    await using fx = await fixture("claude", {
      getSettings: () => recent,
      maxDurationMsPerPass: 50,
    });
    const resolveSegments = fx.segments.getMockImplementation()!;
    fx.segments.mockImplementationOnce((...args) => {
      now = 30;
      return resolveSegments(...args);
    });
    const realRead = appendSource.readAppendSourceBatch;
    const read = vi.spyOn(appendSource, "readAppendSourceBatch");
    read.mockImplementationOnce(async (...args) => {
      const batch = await realRead(...args);
      now = 50;
      return batch;
    });
    const writeBatch = vi.spyOn(fx.store, "writeBatch");
    await writeFile(fx.file, '{"type":"system"}\n'.repeat(300));
    await fx.list();
    await vi.waitFor(() => expect(writeBatch).toHaveBeenCalledTimes(1));
    await yieldToEventLoop();
    expect(read).toHaveBeenCalledExactlyOnceWith(
      expect.any(Array),
      expect.objectContaining({
        budget: expect.objectContaining({ deadlineMs: 20 }),
      }),
    );
    expect(fx.store.checkpoints().get(fx.session.sessionId)?.done).toBe(false);
  });

  it("stops reading inside a large append batch when its deadline expires", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const realRange = ingestion.readTranscriptRange;
    const read = vi.fn();
    vi.spyOn(ingestion, "readTranscriptRange").mockImplementationOnce(
      (readChunk, ...args) =>
        realRange(
          async (path, offset, length) => {
            const chunk = await readChunk(path, offset, length);
            read(length);
            now = 200;
            return chunk;
          },
          ...args,
        ),
    );
    await using fx = await fixture();
    const line =
      JSON.stringify({ type: "system", data: " ".repeat(65_000) }) + "\n";
    await writeFile(fx.file, line.repeat(8));
    const writeBatch = vi.spyOn(fx.store, "writeBatch");
    await fx.list();
    await vi.waitFor(() => expect(writeBatch).toHaveBeenCalledTimes(1));
    expect(read).toHaveBeenCalledExactlyOnceWith(64 * 1024);
    expect(fx.store.checkpoints().get(fx.session.sessionId)?.done).toBe(false);
  });

  it.each<MediaGallerySettings>([
    { ...recent, enabled: false },
    { ...recent, backfill: "off" },
  ])(
    "aborts the active reader immediately on settings change to %j",
    async (next) => {
      let settings: MediaGallerySettings = recent;
      await using fx = await fixture("claude", { getSettings: () => settings });
      const realRead = appendSource.readAppendSourceBatch;
      let reading: AbortSignal | undefined;
      vi.spyOn(appendSource, "readAppendSourceBatch").mockImplementationOnce(
        async (...args) => {
          const signal = args[1].signal;
          reading = signal;
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          return realRead(...args);
        },
      );
      await fx.list();
      await vi.waitFor(() => expect(reading).toBeDefined());
      settings = next;
      fx.index.applySettings(settings);
      expect(reading?.aborted).toBe(true);
      expect((await fx.list()).indexing).toEqual(idle);
      await fx.index.close();
      expect(fx.store.checkpoints().size).toBe(0);
    },
  );

  it("aborts an active backfill pass and clears both items and checkpoints on clear()", async () => {
    await using fx = await fixture("claude", { getSettings: () => recent });
    fx.index.observe({}, fx.session, text("live", "[live](latest.png)"));
    expect(fx.index.count()).toBe(1);
    const realRead = appendSource.readAppendSourceBatch;
    let reading: AbortSignal | undefined;
    vi.spyOn(appendSource, "readAppendSourceBatch").mockImplementationOnce(
      async (...args) => {
        const signal = args[1].signal;
        reading = signal;
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return realRead(...args);
      },
    );
    await fx.list();
    await vi.waitFor(() => expect(reading).toBeDefined());
    const cleared = await fx.index.clear();
    expect(reading?.aborted).toBe(true);
    expect(cleared).toBe(1);
    expect(fx.index.count()).toBe(0);
    expect(fx.store.checkpoints().size).toBe(0);
  });

  it.each([
    ["an unknown ancestor", 2 * 1024 * 1024],
    ["too little header budget", 64 * 1024],
  ] as const)(
    "defers a Codex source with %s and indexes the next session in the same pass",
    async (_reason, maxBytesPerPass) => {
      await using fx = await fixture("codex", {
        getSettings: () => recent,
        maxBytesPerPass,
      });
      const sibling = join(fx.dir, "ready.jsonl");
      fx.addRow({
        ...fx.row,
        sessionId: "ready",
        nativeSessionId: "ready-native",
        provider: "claude",
        catalogFamily: "claude",
        updatedAt: new Date(Date.parse(at) - 1000).toISOString(),
        location: { kind: "file", path: sibling },
      });
      await writeFile(
        sibling,
        JSON.stringify(text("ready-message", "[image](ready.png)")) + "\n",
      );
      await writeFile(
        fx.file,
        JSON.stringify({
          timestamp: at,
          type: "session_meta",
          payload: {
            id: fx.row.nativeSessionId,
            timestamp: at,
            cwd: fx.dir,
            originator: "yep-anywhere",
            cli_version: "0.152.1",
            history_mode: "paginated",
            history_base: {
              thread_id: "11111111-1111-7111-8111-111111111111",
              end_ordinal_exclusive: 2,
              end_byte_offset: 256,
            },
          },
        }) + "\n",
      );
      fx.segments.mockImplementation((row, signal, budget) =>
        row.catalogFamily === "codex"
          ? resolveCodexMediaSegments(
              fx.file,
              row.nativeSessionId,
              fx.dir,
              signal,
              budget,
            )
          : Promise.resolve([{ path: sibling }]),
      );

      await fx.list();
      await vi.waitFor(() =>
        expect(fx.store.checkpoints().get("ready")?.done).toBe(true),
      );
      expect(fx.store.checkpoints().has(fx.row.sessionId)).toBe(false);
      expect(fx.segments.mock.calls.map(([row]) => row.sessionId)).toEqual([
        fx.row.sessionId,
        "ready",
      ]);
    },
  );

  it("matches the projected Antigravity prompt, planner and tool result IDs across batches", async () => {
    await using fx = await fixture("antigravity");
    const upload = join(fx.dir, "upload.png");
    const records = [
      // Put the planner at the end of a batch so its results need the checkpoint.
      ...Array.from({ length: 126 }, () => ({
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        content:
          "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nquiet\n</SYSTEM_MESSAGE>",
      })),
      {
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: `<USER_REQUEST>\n![Sketch](sketch.svg)\n\nUser uploaded files:\n- [Upload](<${upload}>) (20 bytes, image/png)\n</USER_REQUEST>`,
      },
      {
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        content: "[plan](plan.jpg)",
        tool_calls: [
          {
            name: "read_file",
            args: { Path: JSON.stringify(join(fx.dir, "read.png")) },
          },
          { name: "view_file", args: { Path: "view.png" } },
          { name: "write_file", args: { Path: "created.png", Content: "" } },
          { name: "view_file", args: { Path: "README.md" } },
          { name: "take_screenshot", args: {} },
        ],
      },
      { type: "GENERIC", source: "MODEL", content: "Read the file" },
      { type: "GENERIC", source: "MODEL", content: "" },
      { type: "GENERIC", source: "MODEL", content: "Wrote the file" },
      {
        type: "GENERIC",
        source: "MODEL",
        content: "[README logo](docs/logo.png)",
      },
      {
        type: "GENERIC",
        source: "MODEL",
        content: "Screenshot attached",
        media: [{ type: "image", data: PNG, mime_type: "image/png" }],
      },
    ];
    await writeFile(
      fx.file,
      records
        .map((record, step_index) =>
          JSON.stringify({
            ...record,
            step_index,
            status: "DONE",
            created_at: at,
          }),
        )
        .join("\n") + "\n",
    );
    const transcript = await projectAntigravityLog(
      antigravityLogLines(createReadStream(fx.file)),
      { conversationId: fx.row.nativeSessionId, ownerLive: false },
    );
    if (transcript.status !== "known") throw new Error(transcript.reason);
    const prompt = transcript.messages.find(
      (message) =>
        typeof message.message?.content === "string" &&
        message.message.content.includes("Sketch"),
    )!;
    const planner = transcript.messages.find(
      (message) => message.message?.content === "[plan](plan.jpg)",
    )!;
    const [read, view, , , screenshot] = transcript.messages.filter(
      (message) =>
        Array.isArray(message.message?.content) &&
        message.message.content.some((part) => part.type === "tool_result"),
    );
    const page = await fx.complete();
    expect(page.items).toHaveLength(6);
    expect(page.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          messageId: prompt.uuid,
          label: "Sketch",
          sourceKind: "markdown_path",
        }),
        expect.objectContaining({
          messageId: prompt.uuid,
          label: "Upload",
          sourceKind: "attachment",
        }),
        expect.objectContaining({ messageId: planner.uuid, label: "plan" }),
        expect.objectContaining({
          messageId: read!.uuid,
          label: "read.png",
          sourceKind: "tool_result",
        }),
        expect.objectContaining({
          messageId: view!.uuid,
          label: "view.png",
          sourceKind: "tool_result",
        }),
        expect.objectContaining({
          messageId: screenshot!.uuid,
          mimeType: "image/png",
          sourceKind: "tool_result",
        }),
      ]),
    );
    const image = page.items.find(
      (item) => item.messageId === screenshot!.uuid && item.mediaId,
    )!;
    const locator = fx.store.get(image.id)!.sourceLocator!;
    expect(
      (
        await readLocatedMedia(locator, new AbortController().signal)
      )?.bytes.toString("base64"),
    ).toBe(PNG);
  });

  it("rejects missing, invalid and escaping Antigravity brain logs", async () => {
    await using fx = await fixture("antigravity");
    const signal = new AbortController().signal;
    expect(await resolveAntigravityMediaSegments(fx.row, signal)).toEqual([]);
    expect((await fx.complete()).indexing).toEqual({
      inProgress: false,
      indexedSessions: 1,
      totalSessions: 1,
    });
    expect(
      await resolveAntigravityMediaSegments(
        { ...fx.row, nativeSessionId: "../outside" },
        signal,
      ),
    ).toEqual([]);
    const outside = await mkdtemp(join(tmpdir(), "media-outside-"));
    dirs.push(outside);
    const target = join(outside, "transcript.jsonl");
    await writeFile(target, "outside data");
    await symlink(target, fx.file, "file");
    expect(await resolveAntigravityMediaSegments(fx.row, signal)).toEqual([]);
  });

  it("matches Pi transcript IDs and recovers inline user and tool images", async () => {
    await using fx = await fixture("pi");
    const image = { type: "image", data: PNG, mimeType: "image/png" };
    const messages = [
      {
        role: "user",
        yaMessageId: "live-pi-user",
        content: [{ type: "text", text: "[input](input.png)" }, image],
      },
      {
        role: "assistant",
        yaMessageId: "live-pi-assistant",
        content: [
          { type: "text", text: "[output](output.png)" },
          {
            type: "toolCall",
            id: "read",
            name: "read",
            arguments: { path: "read.png" },
          },
          { type: "toolCall", id: "capture", name: "capture", arguments: {} },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "read",
        toolName: "read",
        isError: false,
        content: [{ type: "text", text: "Done" }],
      },
      {
        role: "toolResult",
        toolCallId: "capture",
        toolName: "capture",
        isError: false,
        content: [image],
      },
    ];
    await writeFile(
      fx.file,
      [
        {
          type: "session",
          version: 3,
          id: fx.row.nativeSessionId,
          cwd: fx.dir,
          timestamp: at,
        },
        ...messages.map((message, index) => ({
          type: "message",
          id: `pi-${index}`,
          parentId: index === 0 ? null : `pi-${index - 1}`,
          timestamp: at,
          message,
        })),
      ]
        .map((record) => JSON.stringify(record))
        .join("\n") + "\n",
    );
    const reader = new PiSessionReader({
      sessionsDir: fx.dir,
      projectPath: fx.dir,
    });
    let loaded: Awaited<ReturnType<PiSessionReader["getSession"]>>;
    try {
      loaded = await reader.getSession(
        fx.row.nativeSessionId,
        fx.session.projectId,
      );
    } finally {
      reader.close();
    }
    if (loaded?.data.provider !== "pi")
      throw new Error("Pi session did not load");
    const [user, assistant, read, capture] = loaded.data.session.messages;
    expect(user!.uuid).toBe("live-pi-user");
    const page = await fx.complete();
    expect(page.items).toHaveLength(5);
    expect(page.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ messageId: user!.uuid, label: "input" }),
        expect.objectContaining({
          messageId: assistant!.uuid,
          label: "output",
        }),
        expect.objectContaining({
          messageId: read!.uuid,
          label: "read.png",
          sourceKind: "tool_result",
        }),
      ]),
    );
    for (const [messageId, sourceKind] of [
      [user!.uuid, "attachment"],
      [capture!.uuid, "tool_result"],
    ]) {
      const entry = page.items.find(
        (item) =>
          item.messageId === messageId && item.sourceKind === sourceKind,
      )!;
      const locator = fx.store.get(entry.id)!.sourceLocator!;
      expect(
        (
          await readLocatedMedia(locator, new AbortController().signal)
        )?.bytes.toString("base64"),
      ).toBe(PNG);
    }
  });

  it("indexes upload metadata, markdown paths and tool images on demand and advances by appended bytes", async () => {
    await using fx = await fixture();
    const read = vi.spyOn(appendSource, "readAppendSourceBatch");
    const photo = join(fx.dir, "screen capture.png");
    const result = {
      type: "user",
      uuid: "result",
      timestamp: at,
      toolUseResult: {
        type: "image",
        file: { base64: PNG, type: "image/png" },
      },
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool-id",
            content: "Read image",
          },
        ],
      },
    };
    const filler = { type: "system", junk: " ".repeat(200_000) };
    await writeFile(
      fx.file,
      [
        filler,
        text(
          "user",
          `Please review\n\nUser uploaded files:\n- [Upload](<${photo}>) (20 bytes, image/png, 9x8)`,
          "user",
        ),
        text(
          "md",
          "![Chart](<screen capture.png>) [Video](demo.mp4) [external](https://example.com/skip.png) and ./figures/bare.svg",
        ),
        result,
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );
    expect(fx.segments).not.toHaveBeenCalled();
    const page = await fx.complete();
    expect(page.indexing).toEqual({
      inProgress: false,
      totalSessions: 1,
      indexedSessions: 1,
    });
    expect(page.items).toHaveLength(5);
    expect(page.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceKind: "attachment",
          label: "Upload",
          filePath: photo,
          width: 9,
          height: 8,
          role: "user",
        }),
        expect.objectContaining({
          sourceKind: "markdown_path",
          label: "Chart",
          sessionTitle: "Picture meeting",
        }),
        expect.objectContaining({
          sourceKind: "markdown_path",
          label: "Video",
          mediaKind: "video",
        }),
        expect.objectContaining({
          sourceKind: "tool_result",
          role: "tool",
          width: 1,
          height: 1,
          messageId: "result",
        }),
      ]),
    );
    const inline = page.items.find(
      (item) => item.sourceKind === "tool_result",
    )!;
    const stored = fx.store.get(inline.id)!;
    const locator = stored.sourceLocator!;
    expect(locator.offset).toBeGreaterThan(200_000);
    expect(locator.byteLength).toBe(Buffer.byteLength(JSON.stringify(result)));
    expect(JSON.stringify(stored)).not.toContain(PNG);
    expect(page.items.every((item) => !("sourceLocator" in item))).toBe(true);
    expect(
      (
        await readLocatedMedia(locator, new AbortController().signal)
      )?.bytes.toString("base64"),
    ).toBe(PNG);
    expect(
      await readLocatedMedia(
        { ...locator, inline: { ...locator.inline!, contentHash: "wrong" } },
        new AbortController().signal,
      ),
    ).toBeUndefined();
    const originalCursor = fx.store
      .checkpoints()
      .get(fx.session.sessionId)?.cursor;
    expect(
      (await fx.complete({ dedup: true, search: "MEETING" })).items,
    ).toHaveLength(4);
    expect(fx.segments).toHaveBeenCalledTimes(1);
    await appendFile(
      fx.file,
      JSON.stringify(text("new", "[new](extra.jpg)")) + "\n",
    );
    fx.publish();
    const next = await fx.complete();
    expect(fx.segments).toHaveBeenCalledTimes(2);
    expect((await read.mock.results[1]?.value)?.bytesRead).toBeLessThan(10_000);
    expect(next.items).toHaveLength(6);
    const appended = fx.store.get(
      next.items.find((item) => item.messageId === "new")!.id,
    );
    expect(appended?.sourceLocator?.offset).toBeGreaterThan(
      locator.offset + locator.byteLength,
    );
    expect(fx.store.checkpoints().get(fx.session.sessionId)?.cursor).not.toBe(
      originalCursor,
    );
    await writeFile(
      fx.file,
      JSON.stringify(text("replacement", "[new](replacement.jpg)")) + "\n",
    );
    fx.publish();
    expect((await fx.complete()).items.map((item) => item.messageId)).toEqual([
      "replacement",
    ]);
  });

  it("joins managed live tool handles to Codex native output and keeps their byte locator", async () => {
    await using fx = await fixture("codex");
    const record = {
      timestamp: at,
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call-1",
        output: [
          { type: "input_image", image_url: `data:image/png;base64,${PNG}` },
        ],
      },
    };
    await writeFile(fx.file, JSON.stringify(record) + "\n");
    fx.index.observe({}, fx.session, {
      type: "user",
      uuid: "call-1-result",
      timestamp: at,
      toolResultMedia: [
        {
          state: "stored",
          toolCallId: "call-1",
          id: "known-handle",
          mimeType: "image/png",
        },
      ],
    });
    const first = await fx.index.list(
      {},
      () => true,
      undefined,
      new AbortController().signal,
    );
    expect(first.items).toMatchObject([{ mediaId: "known-handle" }]);
    const final = await fx.complete();
    expect(final.items).toHaveLength(1);
    expect(final.items[0]?.id).toBe(first.items[0]?.id);
    const locator = fx.store.get(final.items[0]!.id)?.sourceLocator;
    expect(
      (
        await readLocatedMedia(locator!, new AbortController().signal)
      )?.bytes.toString("base64"),
    ).toBe(PNG);
  });

  it("indexes a Grok video tool output without reading the referenced video", async () => {
    await using fx = await fixture("grok");
    await writeFile(
      fx.file,
      JSON.stringify({
        timestamp: at,
        params: {
          update: {
            sessionUpdate: "tool_call_update",
            status: "completed",
            toolCallId: "video-1",
            rawOutput: {
              type: "ReferenceToVideo",
              path: join(fx.dir, "clip.mp4"),
            },
          },
        },
      }) + "\n",
    );
    const page = await fx.complete();
    expect(page.items).toMatchObject([
      {
        label: "clip.mp4",
        mediaKind: "video",
        sourceKind: "tool_result",
        messageId: "video-1:result",
      },
    ]);
  });

  it("cancels a batch on shutdown without committing its checkpoint", async () => {
    await using fx = await fixture();
    let pendingSignal: AbortSignal | undefined;
    fx.segments.mockImplementationOnce(async (_row, signal) => {
      pendingSignal = signal;
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return [{ path: fx.file }];
    });
    await fx.index.list(
      {},
      () => true,
      undefined,
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(pendingSignal).toBeDefined());
    await fx.index.close();
    expect(pendingSignal?.aborted).toBe(true);
    expect(fx.store.checkpoints().size).toBe(0);
  });
});
