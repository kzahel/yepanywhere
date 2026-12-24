import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { DEFAULT_MEDIA_GALLERY_SETTINGS } from "@yep-anywhere/shared/media-gallery";
import { expect, it, vi } from "vitest";
import { MediaIndexService } from "../../src/media/MediaIndexService.js";
import {
  MediaIndexStore,
  type GallerySession,
} from "../../src/media/MediaIndexStore.js";
import { ToolResultMediaStore } from "../../src/media/ToolResultMediaStore.js";
import { readLocatedMedia } from "../../src/media/media-index-extraction.js";
import {
  createPiStreamState,
  mapPiEvent,
  piToolResultUuid,
} from "../../src/sdk/providers/pi-event-mapping.js";
import type { ProjectedCatalogRow } from "../../src/sessions/catalog-identity.js";
import { openCacheDatabase } from "../../src/storage/cache-sqlite.js";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=";
const jpeg =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQj/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCewFIh3//Z";

it("rejoins Pi live read images with byte locators after losing the transient store", async () => {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "pi-media-restart-")),
  );
  const projectId = toUrlProjectId(dir);
  const session: GallerySession = {
    sessionId: "pi-public",
    provider: "pi",
    projectId,
  };
  const timestamp = new Date().toISOString();
  const file = join(dir, "pi-native.jsonl");
  const result = {
    details: { imageUnsupportedByModel: "local-text-model" },
    content: [
      { type: "text" as const, text: "Read images" },
      { type: "image" as const, data: png, mimeType: "image/png" },
      { type: "image" as const, data: jpeg, mimeType: "image/jpeg" },
    ],
  };
  const assistant = {
    role: "assistant" as const,
    yaMessageId: "pi-live-call",
    content: [
      {
        type: "toolCall" as const,
        id: "read-pictures",
        name: "read",
        arguments: { path: "picture.png" },
      },
    ],
  };
  const prefix =
    [
      { type: "session", version: 3, id: "pi-native", cwd: dir, timestamp },
      {
        type: "message",
        id: "root",
        parentId: null,
        timestamp,
        message: { role: "user", content: "Inspect pictures" },
      },
      {
        type: "message",
        id: "call",
        parentId: "root",
        timestamp,
        message: assistant,
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n";
  const resultLine = JSON.stringify({
    type: "message",
    id: "result",
    parentId: "call",
    timestamp,
    message: {
      role: "toolResult",
      toolCallId: "read-pictures",
      toolName: "read",
      isError: false,
      ...result,
    },
  });
  const activeLeaf = JSON.stringify({
    type: "message",
    id: "active-leaf",
    parentId: "root",
    timestamp,
    message: { role: "user", content: "Switch to another branch" },
  });
  const source: ProjectedCatalogRow = {
    ...session,
    projectId,
    nativeSessionId: "pi-native",
    catalogFamily: "pi",
    storeKey: dir,
    projectPath: dir,
    projectIdentityKey: dir,
    updatedAt: timestamp,
    fidelity: "head",
    sourceVersion: "version-1",
    location: { kind: "file", path: file },
  };
  const signal = new AbortController().signal;
  function start(backfill: "off" | "recent") {
    const database = openCacheDatabase({ dataDir: dir });
    const transient = new ToolResultMediaStore();
    const store = new MediaIndexStore(database);
    const index = new MediaIndexService(store, {
      transient,
      live: () => [session],
      discovering: () => false,
      getSettings: () => ({
        ...DEFAULT_MEDIA_GALLERY_SETTINGS,
        enabled: true,
        backfill,
      }),
      changes: async (mark) => ({
        mark: { catalogEpoch: "test", catalogGeneration: 1 },
        full: !mark,
        rows: mark ? [] : [["pi", { ...session, source }]],
        removed: [],
      }),
      segments: async () => [{ path: file }],
    });
    return {
      index,
      store,
      transient,
      list: () => index.list({}, () => true, undefined, signal),
      async [Symbol.asyncDispose]() {
        await index.close();
        transient.close();
        database.close();
      },
    };
  }

  try {
    let ids: string[];
    let handles: string[];
    {
      await using live = start("off");
      const stream = createPiStreamState("agent_settled");
      const proc = {};
      const materializer = live.transient.createMaterializer(
        {
          provider: "pi",
          projectId,
          projectPath: dir,
          getSessionId: () => session.sessionId,
        },
        { live: true },
      );
      for (const event of [
        { type: "message_end" as const, message: assistant },
        {
          type: "tool_execution_end" as const,
          toolName: "read",
          toolCallId: "read-pictures",
          result,
          isError: false,
        },
      ]) {
        for (const message of mapPiEvent(event, session.sessionId, stream, () =>
          Date.parse(timestamp),
        ))
          live.index.observe(
            proc,
            session,
            await materializer.materializeMessage(message),
          );
      }
      const items = (await live.list()).items;
      expect(
        items
          .map(({ mimeType }) => mimeType)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      ).toEqual(["image/jpeg", "image/png"]);
      expect(
        items.every(
          ({ messageId }) => messageId === piToolResultUuid("read-pictures"),
        ),
      ).toBe(true);
      ids = items
        .map(({ id }) => id)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      handles = items.map(({ mediaId }) => mediaId!);
      for (const { id, mediaId } of items) {
        expect(live.store.get(id)?.sourceLocator).toBeUndefined();
        expect(
          await live.transient.getMediaFile(
            dir,
            projectId,
            session.sessionId,
            mediaId!,
          ),
        ).toMatchObject({ persistent: false });
      }
    }
    await writeFile(file, `${prefix}${resultLine}\n${activeLeaf}\n`);
    await using restarted = start("recent");
    for (const handle of handles)
      expect(
        await restarted.transient.getMediaFile(
          dir,
          projectId,
          session.sessionId,
          handle,
        ),
      ).toBeNull();
    const items = await vi.waitFor(async () => {
      const page = await restarted.list();
      expect(page.indexing.inProgress).toBe(false);
      expect(restarted.store.checkpoints().get(session.sessionId)?.done).toBe(
        true,
      );
      return page.items;
    });
    expect(
      items.map(({ id }) => id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ).toEqual(ids);
    for (const item of items) {
      const locator = restarted.store.get(item.id)?.sourceLocator;
      expect(locator).toMatchObject({
        path: file,
        offset: Buffer.byteLength(prefix),
        byteLength: Buffer.byteLength(resultLine),
        inline: {
          toolCallId: "read-pictures",
          index: item.mimeType === "image/png" ? 0 : 1,
        },
      });
      const image = await readLocatedMedia(locator!, signal);
      expect(image?.mimeType).toBe(item.mimeType);
      expect(image?.bytes.toString("base64")).toBe(
        item.mimeType === "image/png" ? png : jpeg,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
