import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import type { MediaGalleryQuery } from "@yep-anywhere/shared/media-gallery";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MediaIndexService,
  type MediaCatalogRow,
} from "../../src/media/MediaIndexService.js";
import { MediaIndexStore } from "../../src/media/MediaIndexStore.js";
import { readLocatedMedia } from "../../src/media/media-index-extraction.js";
import type { ProjectedCatalogRow } from "../../src/sessions/catalog-identity.js";
import * as appendSource from "../../src/sessions/transcript-append-source.js";
import { openCacheDatabase } from "../../src/storage/cache-sqlite.js";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
const at = "2026-12-21T09:00:00.000Z";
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

async function fixture(provider: "claude" | "codex" | "grok" = "claude") {
  const dir = await mkdtemp(join(tmpdir(), "media-index-"));
  dirs.push(dir);
  const projectId = toUrlProjectId(dir);
  const file = join(
    dir,
    provider === "grok" ? "updates.jsonl" : "session.jsonl",
  );
  const session = {
    projectId,
    sessionId: "public-session",
    provider,
    sessionTitle: "Picture meeting",
  };
  const row: ProjectedCatalogRow = {
    ...session,
    nativeSessionId: "native-session",
    catalogFamily: provider,
    storeKey: "test",
    projectPath: dir,
    projectIdentityKey: dir,
    updatedAt: at,
    fidelity: "head",
    sourceVersion: "v1",
    location: {
      kind: "file",
      path: provider === "grok" ? join(dir, "summary.json") : file,
    },
  };
  let current: MediaCatalogRow = { ...session, source: row };
  let generation = 1;
  const database = openCacheDatabase({ dataDir: dir });
  const store = new MediaIndexStore(database);
  const segments = vi.fn(
    async (_row: ProjectedCatalogRow, _signal: AbortSignal) => [{ path: file }],
  );
  const index = new MediaIndexService(store, {
    changes: async (mark) => ({
      mark: { catalogEpoch: "test", catalogGeneration: generation },
      full: !mark,
      rows: mark?.catalogGeneration === generation ? [] : [["key", current]],
      removed: [],
    }),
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
    publish: () => {
      current = {
        ...session,
        source: { ...row, sourceVersion: `v${++generation}` },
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
