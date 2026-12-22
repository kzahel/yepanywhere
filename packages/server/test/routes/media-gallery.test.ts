import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import {
  DEFAULT_MEDIA_GALLERY_SETTINGS,
  type MediaGalleryPage,
} from "@yep-anywhere/shared/media-gallery";
import { Hono } from "hono";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PRINCIPAL_VARIABLE,
  Principal,
} from "../../src/auth/principal.js";
import {
  MediaIndexService,
  type MediaCatalogRow,
} from "../../src/media/MediaIndexService.js";
import { MediaIndexStore } from "../../src/media/MediaIndexStore.js";
import { MediaThumbnailService } from "../../src/media/MediaThumbnailService.js";
import {
  extractNativeMedia,
  readLocatedMedia,
} from "../../src/media/media-index-extraction.js";
import { ToolResultMediaStore } from "../../src/media/ToolResultMediaStore.js";
import { createLimitedUsersMiddleware } from "../../src/middleware/limited-users.js";
import { ProjectStoragePolicy } from "../../src/projects/projectStoragePolicy.js";
import { createMediaGalleryRoutes } from "../../src/routes/media-gallery.js";
import { createSessionPathScopeResolver } from "../../src/routes/session-path-scope.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { openCacheDatabase } from "../../src/storage/cache-sqlite.js";

import { createApp } from "../setup/create-app.js";

vi.mock("../../src/media/media-index-extraction.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../src/media/media-index-extraction.js")
    >();
  return { ...actual, readLocatedMedia: vi.fn(actual.readLocatedMedia) };
});

it("gates all media endpoints by default and applies persisted settings to an embedded app", async () => {
  const root = await mkdtemp(join(tmpdir(), "gallery-settings-"));
  const settings = new ServerSettingsService({ dataDir: root });
  await settings.initialize();
  const instance = createApp({
    dataDir: root,
    getCatalogFamilies: () => [],
    serverSettingsService: settings,
  });
  const headers = {
    "X-Yep-Anywhere": "true",
    "Content-Type": "application/json",
  };
  const gallery = "/api/media";
  const id = "a".repeat(64);
  const paths = [gallery, `${gallery}/${id}/thumb`, `${gallery}/${id}/content`];
  const put = (enabled: boolean) =>
    instance.app.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ mediaGallery: { enabled } }),
    });
  try {
    for (const path of paths) {
      const response = await instance.app.request(path, { headers });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: "Media gallery is disabled",
      });
    }
    // Status and cache clear stay available to superusers while disabled.
    const disabledStatus = await instance.app.request("/api/media/status", {
      headers,
    });
    expect(disabledStatus.status).toBe(200);
    expect(await disabledStatus.json()).toMatchObject({
      ffmpegAvailable: expect.any(Boolean),
      cache: { indexedItems: 0, thumbnailCount: 0, thumbnailBytes: 0 },
    });
    const disabledClear = await instance.app.request("/api/media/cache", {
      method: "DELETE",
      headers,
    });
    expect(disabledClear.status).toBe(200);
    expect(await disabledClear.json()).toEqual({
      clearedItems: 0,
      clearedThumbnails: 0,
      freedBytes: 0,
    });
    expect((await put(true)).status).toBe(200);
    const response = await instance.app.request(gallery, { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [],
      nextCursor: null,
      indexing: { inProgress: false, indexedSessions: 0, totalSessions: 0 },
    });
    for (const path of paths.slice(1)) {
      expect((await instance.app.request(path, { headers })).status).toBe(404);
    }
    expect((await put(false)).status).toBe(200);
    expect((await instance.app.request(gallery, { headers })).status).toBe(403);
  } finally {
    await instance.disposeSessionReaders();
    await rm(root, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "media-route-"));
  const dataDir = join(root, "data");
  const allowedPath = join(root, "allowed");
  const deniedPath = join(root, "denied");
  const allowedId = toUrlProjectId(allowedPath);
  const deniedId = toUrlProjectId(deniedPath);
  const allowed = {
    sessionId: "session-a",
    projectId: allowedId,
    provider: "claude",
    sessionTitle: "Visible title",
    projectName: "Visible project",
  } as const;
  const denied = {
    sessionId: "session-b",
    projectId: deniedId,
    provider: "grok",
    sessionTitle: "Private title",
    projectName: "Private project",
  } as const;
  await Promise.all([mkdir(allowedPath), mkdir(deniedPath)]);
  const database = openCacheDatabase({ dataDir });
  const store = new MediaIndexStore(database);
  const sessions: MediaCatalogRow[] = [allowed, denied];
  const media = new ToolResultMediaStore({ dataDir });
  const index = new MediaIndexService(store, {
    getSettings: () => ({ ...DEFAULT_MEDIA_GALLERY_SETTINGS, enabled: true }),
    transient: media,
    changes: async (mark) => ({
      mark: { catalogEpoch: "test", catalogGeneration: 1 },
      full: !mark,
      rows: mark ? [] : sessions.map((row) => [row.sessionId, row]),
      removed: [],
    }),
    discovering: () => false,
    live: () => [],
    segments: async () => [],
  });
  const storage = new ProjectStoragePolicy({
    dataDir,
    getMode: () => "app-data",
  });
  const grant = {
    newSessionProjects: [],
    joinProjects: [],
    viewProjects: [allowedId],
    joinStaleOffsetMinutes: 0,
    lock: {},
  };
  const sessionAccess = {
    resolve: async (id: string) => {
      const session = sessions.find((row) => row.sessionId === id);
      return session
        ? {
            projectId: session.projectId,
            provider: session.provider,
            lastActivityMs: null,
            createdByUser: session.owner,
            sandboxed: false,
          }
        : null;
    },
  };
  const access = createLimitedUsersMiddleware({
    getActiveGrants: (username) => (username === "viewer" ? grant : null),
    getSuperuserIdentity: () => null,
    getCookieSessionUsername: async (c) => c.req.header("test-user") ?? null,
    getCookieSecret: () => "test fixture",
    sessionAccess: sessionAccess as Parameters<
      typeof createLimitedUsersMiddleware
    >[0]["sessionAccess"],
  });
  const app = new Hono<{
    Variables: Record<typeof PRINCIPAL_VARIABLE, Principal>;
  }>();
  const thumbnails = new MediaThumbnailService(dataDir);
  let videoThumbnails = false;
  let ffmpegAvailable = false;
  let extractVideoFrame: (filePath: string) => Promise<Buffer | undefined> =
    async () => undefined;
  app.use("/api/*", access);
  app.route(
    "/api",
    createMediaGalleryRoutes({
      index,
      sessionAccess,
      hiddenProjects: async () => new Set(),
      scanner: { listProjects: async () => [] },
      storagePolicy: storage,
      scope: createSessionPathScopeResolver({
        sandboxStateRoot: join(dataDir, "session-sandboxes"),
        allowedPaths: () => [allowedPath, deniedPath],
        includeProjects: () => false,
        sessionMetadataService: {
          getMetadata: (id) => {
            const session = sessions.find((row) => row.sessionId === id);
            return (
              session && {
                workingProjectId: session.projectId as typeof allowedId,
              }
            );
          },
        },
      }),
      media,
      thumbnails,
      videoThumbnailsEnabled: () => videoThumbnails,
      isFfmpegAvailable: async () => ffmpegAvailable,
      extractVideoFrame: (filePath) => extractVideoFrame(filePath),
    }),
  );
  const seed = (
    row: MediaCatalogRow,
    uuid: string,
    content: string,
    timestamp = 1770000000,
  ) =>
    index.observe({}, row, {
      type: "assistant",
      uuid,
      timestamp,
      message: { role: "assistant", content },
    });
  const request = (path: string, headers: HeadersInit = {}, method = "GET") =>
    app.request(path, { method, headers });
  const appRequestDelete = (headers: HeadersInit = {}) =>
    app.request("/api/media/cache", { method: "DELETE", headers });
  const list = async (query = "", headers?: HeadersInit) => {
    const response = await request(`/api/media${query}`, headers);
    expect(response.status).toBe(200);
    return (await response.json()) as MediaGalleryPage;
  };

  return {
    root,
    dataDir,
    allowedPath,
    deniedPath,
    allowedId,
    deniedId,
    allowed,
    denied,
    app,
    thumbnails,
    request,
    appRequestDelete,
    list,
    seed,
    index,
    storage,
    grant,
    sessions,
    setVideoThumbnails(enabled: boolean) {
      videoThumbnails = enabled;
    },
    setFfmpegAvailable(available: boolean) {
      ffmpegAvailable = available;
    },
    setExtractVideoFrame(
      fn: (filePath: string) => Promise<Buffer | undefined>,
    ) {
      extractVideoFrame = fn;
    },
    async close() {
      media.close();
      await index.close();
      database.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("media-gallery routes", () => {
  let fx: Awaited<ReturnType<typeof fixture>>;
  const viewer = { "test-user": "viewer" };
  beforeEach(async () => {
    fx = await fixture();
  });
  afterEach(async () => {
    await fx.close();
  });

  it("applies authorization before scope search, dedup and stable cursor pagination", async () => {
    fx.seed(fx.allowed, "one", "[Older](photo.png)", 1769999999);
    fx.seed(fx.allowed, "two", "[Newer](photo.png) [Clip](demo.webm)");
    fx.seed(
      fx.denied,
      "secret",
      `[Private](<${join(fx.allowedPath, "photo.png")}>)`,
      1770000001,
    );
    const first = await fx.list("?limit=1&dedup=true&search=visible", viewer);
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({
      sessionTitle: "Visible title",
      projectName: "Visible project",
    });
    expect(first.nextCursor).toBeTruthy();
    const second = await fx.list(
      `?limit=1&dedup=true&search=visible&cursor=${first.nextCursor}`,
      viewer,
    );
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect([first.items[0]?.label, second.items[0]?.label].sort()).toEqual([
      "Clip",
      "Newer",
    ]);
    expect(
      (await fx.list("?dedup=true")).items.map((item) => item.label),
    ).toContain("Private");
    expect(
      (
        await fx.list(
          `?projectId=${fx.allowedId}&sessionId=session-a&mediaKind=video&sourceKind=markdown_path`,
          viewer,
        )
      ).items.map((item) => item.label),
    ).toEqual(["Clip"]);
    expect(
      (await fx.request("/api/media?sessionId=session-b", viewer)).status,
    ).toBe(404);
    expect((await fx.request("/api/media?cursor=bad", viewer)).status).toBe(
      400,
    );

    const privateItem = (await fx.list("?sessionId=session-b")).items[0];
    expect(
      (await fx.request(`/api/media/${privateItem!.id}/content`, viewer))
        .status,
    ).toBe(404);
    expect(
      (await fx.request(`/api/media/${privateItem!.id}/thumb`, viewer)).status,
    ).toBe(404);
  });

  it("serves WebP, conditional thumbnails, byte ranges and denies paths outside the limited session", async () => {
    const image = await sharp({
      create: { width: 640, height: 320, channels: 3, background: "orange" },
    })
      .png()
      .toBuffer();
    await writeFile(join(fx.allowedPath, "photo.png"), image);
    await writeFile(join(fx.allowedPath, "clip.webm"), "0123456789");
    const gif = await sharp(image).gif().toBuffer();
    await writeFile(join(fx.allowedPath, "moving.gif"), gif);
    await writeFile(join(fx.allowedPath, "broken.png"), "not a png");
    await writeFile(join(fx.deniedPath, "secret.png"), image);
    await writeFile(
      join(fx.allowedPath, "graphic.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
    );
    fx.seed(
      fx.allowed,
      "media",
      `[Photo](photo.png) [Clip](clip.webm) [SVG](graphic.svg) [GIF](moving.gif) [Broken](broken.png) [Outside](<${join(fx.deniedPath, "secret.png")}>)`,
    );
    const { items } = await fx.list("", viewer);
    const find = (label: string) =>
      items.find((item) => item.label === label)!.id;
    const imageUrl = `/api/media/${find("Photo")}/thumb?w=320`;
    const thumb = await fx.request(imageUrl, viewer);
    expect(thumb.status).toBe(200);
    expect(thumb.headers.get("Content-Type")).toBe("image/webp");
    expect(thumb.headers.get("Cache-Control")).toBe("private, max-age=86400");
    expect(thumb.headers.get("X-Yep-Thumbnail")).toBe("1");
    expect(thumb.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(
      await sharp(Buffer.from(await thumb.arrayBuffer())).metadata(),
    ).toMatchObject({ width: 360, height: 180 });
    const etag = thumb.headers.get("ETag")!;
    const conditional = await fx.request(imageUrl, {
      ...viewer,
      "If-None-Match": `W/${etag}`,
    });
    expect(conditional.status).toBe(304);
    expect(conditional.headers.get("ETag")).toBe(etag);
    expect(await conditional.text()).toBe("");
    await writeFile(
      join(fx.allowedPath, "photo.png"),
      await sharp(image).negate().png().toBuffer(),
    );
    const updated = await fx.request(imageUrl, {
      ...viewer,
      "If-None-Match": etag,
    });
    expect(updated.status).toBe(200);
    expect(updated.headers.get("ETag")).not.toBe(etag);
    await updated.arrayBuffer();

    const video = await fx.request(`/api/media/${find("Clip")}/content`, {
      ...viewer,
      Range: "bytes=2-5",
    });
    expect(video.status).toBe(206);
    expect(video.headers.get("Content-Range")).toBe("bytes 2-5/10");
    expect(await video.text()).toBe("2345");
    expect(
      (await fx.request(`/api/media/${find("Clip")}/thumb`, viewer)).status,
    ).toBe(204);
    expect(
      (await fx.request(`/api/media/${find("Outside")}/content`, viewer))
        .status,
    ).toBe(404);
    const svg = await fx.request(`/api/media/${find("SVG")}/thumb`, viewer);
    expect(svg.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(svg.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(svg.headers.get("X-Yep-Thumbnail")).toBeNull();
    expect(await svg.text()).toContain("<svg");
    for (const [label, type, body] of [
      ["GIF", "image/gif", gif],
      ["Broken", "image/png", Buffer.from("not a png")],
    ] as const) {
      const original = await fx.request(
        `/api/media/${find(label)}/thumb`,
        viewer,
      );
      expect(original.headers.get("Content-Type")).toBe(type);
      expect(original.headers.get("X-Yep-Thumbnail")).toBeNull();
      expect(Buffer.from(await original.arrayBuffer())).toEqual(body);
    }

    fx.grant.viewProjects.splice(0);
    expect(
      (await fx.request(imageUrl, { ...viewer, "If-None-Match": etag })).status,
    ).toBe(404);
  });

  it("classifies local media by the resolved file path before serving bytes", async () => {
    const document = join(fx.allowedPath, "notes.txt");
    const svg = join(fx.allowedPath, "drawing.svg");
    await writeFile(document, "Project notes");
    await writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await symlink(document, join(fx.allowedPath, "document.png"), "file");
    await symlink(svg, join(fx.allowedPath, "drawing.png"), "file");
    fx.seed(
      fx.allowed,
      "links",
      "[Document](document.png) [Drawing](drawing.png)",
    );

    const { items } = await fx.list("", viewer);
    const original = (label: string) =>
      fx.request(
        `/api/media/${items.find((item) => item.label === label)!.id}/content`,
        viewer,
      );
    expect((await original("Document")).status).toBe(404);
    const drawing = await original("Drawing");
    expect(drawing.status).toBe(200);
    expect(drawing.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(drawing.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(await drawing.text()).toContain("<svg");
  });

  it("serves an inline attachment from a newly emitted user message", async () => {
    const image = await sharp({
      create: { width: 7, height: 6, channels: 3, background: "red" },
    })
      .png()
      .toBuffer();
    fx.index.observe({}, fx.allowed, {
      type: "user",
      uuid: "inline-upload",
      timestamp: "2026-12-21T10:00:00Z",
      message: {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: image.toString("base64"),
            },
          },
        ],
      },
    });
    const { items } = await fx.list("?sourceKind=attachment", viewer);
    expect(items).toMatchObject([
      { role: "user", mediaKind: "image", width: 7, height: 6 },
    ]);
    const content = await fx.request(
      `/api/media/${items[0]!.id}/content`,
      viewer,
    );
    expect(content.status).toBe(200);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(image);

    const thumb = await fx.request(`/api/media/${items[0]!.id}/thumb`, viewer);
    expect(thumb.headers.get("X-Yep-Thumbnail")).toBe("1");
    // The cached handle belongs to its session; naming it elsewhere finds nothing.
    const item = fx.index.store.get(items[0]!.id)!;
    expect(item.mediaId).toBeTruthy();
    expect(item.sourceLocator).toBeUndefined();
    const id = "b".repeat(64);
    fx.index.store.writeLive([
      {
        ...item,
        id,
        sessionId: fx.denied.sessionId,
        projectId: fx.denied.projectId,
        provider: fx.denied.provider,
      },
    ]);
    expect((await fx.request(`/api/media/${id}/thumb`)).status).toBe(404);
  });

  it("serves an expired inline tool handle from its indexed native line", async () => {
    const image = await sharp({
      create: { width: 9, height: 7, channels: 3, background: "red" },
    })
      .png()
      .toBuffer();
    const record = {
      type: "user",
      uuid: "tool-result",
      timestamp: "2026-12-21T10:00:00Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool-id",
            content: [
              {
                type: "image",
                mimeType: "image/png",
                data: image.toString("base64"),
              },
            ],
          },
        ],
      },
    };
    const prefix = Buffer.from(
      JSON.stringify({ type: "system", data: " ".repeat(100_000) }) + "\n",
    );
    const line = Buffer.from(JSON.stringify(record));
    const path = join(fx.root, "history.jsonl");
    await writeFile(path, Buffer.concat([prefix, line, Buffer.from("\n")]));
    const items = extractNativeMedia(
      record,
      fx.allowed,
      {
        path,
        offset: prefix.length,
        byteLength: line.length,
      },
      0,
      new Map(),
    );
    expect(items).toHaveLength(1);
    fx.index.store.writeLive(items);
    const original = await fx.request(
      `/api/media/${items[0]!.id}/content`,
      viewer,
    );
    expect(original.status).toBe(200);
    expect(Buffer.from(await original.arrayBuffer())).toEqual(image);

    const thumbUrl = `/api/media/${items[0]!.id}/thumb?w=360`;
    // With both render slots held, a waiting request has not read the transcript.
    const gate = Promise.withResolvers<void>();
    const held = ["one", "two"].map((name) => {
      const started = Promise.withResolvers<void>();
      const render = fx.thumbnails.get(name, 360, "image/png", async () => {
        started.resolve();
        await gate.promise;
        return image;
      });
      return { started: started.promise, render };
    });
    await Promise.all(held.map(({ started }) => started));
    vi.mocked(readLocatedMedia).mockClear();
    const controller = new AbortController();
    const waiting = fx.app.request(thumbUrl, {
      headers: viewer,
      signal: controller.signal,
    });
    const { waiting: queue } = fx.thumbnails as unknown as {
      waiting: Set<unknown>;
    };
    await vi.waitFor(() => expect(queue.size).toBe(1));
    controller.abort();
    // It settles while the slots are still held.
    expect((await waiting).status).toBe(499);
    gate.resolve();
    await Promise.all(held.map(({ render }) => render));
    expect(readLocatedMedia).not.toHaveBeenCalled();

    const rendered = await fx.request(thumbUrl, viewer);
    expect(rendered.headers.get("X-Yep-Thumbnail")).toBe("1");
    const thumbnail = await rendered.arrayBuffer();
    vi.mocked(readLocatedMedia).mockClear();
    const cached = await fx.request(thumbUrl, viewer);
    expect(cached.headers.get("X-Yep-Thumbnail")).toBe("1");
    expect(await cached.arrayBuffer()).toEqual(thumbnail);
    expect(readLocatedMedia).not.toHaveBeenCalled();

    await writeFile(path, prefix);
    expect(
      (await fx.request(`/api/media/${items[0]!.id}/content`, viewer)).status,
    ).toBe(404);
  });

  it("serves only a session's exact managed attachment and refuses symlink aliases", async () => {
    const file = "00000000-0000-4000-8000-000000000000_photo.png";
    const root = await fx.storage.ensureWriteDirectory(
      fx.allowedPath,
      "attachments",
      fx.allowed.sessionId,
    );
    const other = await fx.storage.ensureWriteDirectory(
      fx.deniedPath,
      "attachments",
      fx.denied.sessionId,
    );
    const image = await sharp({
      create: { width: 10, height: 10, channels: 3, background: "blue" },
    })
      .png()
      .toBuffer();
    await writeFile(join(root, file), image);
    await writeFile(join(other, file), image);
    const alias = join(root, file.replace("photo", "alias"));
    await symlink(join(other, file), alias, "file");
    fx.index.observe({}, fx.allowed, {
      type: "user",
      uuid: "files",
      timestamp: 1770000000,
      attachments: [
        { path: join(root, file), originalName: "Mine", size: image.length },
        { path: join(other, file), originalName: "Other" },
        { path: alias, originalName: "Alias" },
      ],
    });
    const { items } = await fx.list("?sourceKind=attachment", viewer);
    const fetch = (label: string) =>
      fx.request(
        `/api/media/${items.find((item) => item.label === label)!.id}/content`,
        viewer,
      );
    const valid = await fetch("Mine");
    expect(valid.status).toBe(200);
    expect(Buffer.from(await valid.arrayBuffer())).toEqual(image);
    expect((await fetch("Other")).status).toBe(404);
    expect((await fetch("Alias")).status).toBe(404);
  });

  it("reports media cache status and clears server index and thumbnails for superusers only", async () => {
    const image = await sharp({
      create: { width: 120, height: 80, channels: 3, background: "green" },
    })
      .png()
      .toBuffer();
    await writeFile(join(fx.allowedPath, "photo.png"), image);
    fx.seed(fx.allowed, "one", "[Photo](photo.png)");
    fx.setFfmpegAvailable(true);

    const { items } = await fx.list("", viewer);
    expect(items).toHaveLength(1);
    const thumb = await fx.request(`/api/media/${items[0]!.id}/thumb?w=360`);
    expect(thumb.status).toBe(200);
    const thumbBytes = (await thumb.arrayBuffer()).byteLength;

    expect((await fx.request("/api/media/status", viewer)).status).toBe(403);
    expect((await fx.appRequestDelete(viewer)).status).toBe(403);

    const statusBefore = await fx.request("/api/media/status");
    expect(statusBefore.status).toBe(200);
    expect(await statusBefore.json()).toEqual({
      ffmpegAvailable: true,
      cache: {
        indexedItems: 1,
        thumbnailCount: 1,
        thumbnailBytes: thumbBytes,
      },
    });

    const cleared = await fx.appRequestDelete();
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({
      clearedItems: 1,
      clearedThumbnails: 1,
      freedBytes: thumbBytes,
    });

    const statusAfter = await fx.request("/api/media/status");
    expect(await statusAfter.json()).toEqual({
      ffmpegAvailable: true,
      cache: {
        indexedItems: 0,
        thumbnailCount: 0,
        thumbnailBytes: 0,
      },
    });
    expect((await fx.list("")).items).toEqual([]);
  });

  it("generates opt-in video poster thumbnails and falls back to 204 when disabled or extraction fails", async () => {
    const frame = await sharp({
      create: { width: 480, height: 270, channels: 3, background: "navy" },
    })
      .png()
      .toBuffer();
    await writeFile(join(fx.allowedPath, "clip.mp4"), "fake-mp4-bytes");
    fx.seed(fx.allowed, "vid", "[Clip](clip.mp4)");
    const { items } = await fx.list("", viewer);
    const clipId = items[0]!.id;

    // Off by default: returns 204 without extracting.
    let calls = 0;
    fx.setExtractVideoFrame(async () => {
      calls++;
      return frame;
    });
    expect(
      (await fx.request(`/api/media/${clipId}/thumb?w=360`, viewer)).status,
    ).toBe(204);
    expect(calls).toBe(0);

    // Enabled: extracts a WebP poster thumbnail and serves 304 on matching ETag.
    fx.setVideoThumbnails(true);
    const thumb = await fx.request(`/api/media/${clipId}/thumb?w=360`, viewer);
    expect(thumb.status).toBe(200);
    expect(thumb.headers.get("Content-Type")).toBe("image/webp");
    expect(
      await sharp(Buffer.from(await thumb.arrayBuffer())).metadata(),
    ).toMatchObject({ format: "webp", width: 360, height: 203 });
    expect(calls).toBe(1);

    const etag = thumb.headers.get("ETag")!;
    const cached = await fx.request(`/api/media/${clipId}/thumb?w=360`, {
      ...viewer,
      "If-None-Match": etag,
    });
    expect(cached.status).toBe(304);
    expect(calls).toBe(1);

    // Failed extraction must return 204, never raw video bytes.
    await fx.appRequestDelete();
    fx.seed(fx.allowed, "vid2", "[Clip](clip.mp4)");
    const { items: refreshed } = await fx.list("", viewer);
    fx.setExtractVideoFrame(async () => undefined);
    const failed = await fx.request(
      `/api/media/${refreshed[0]!.id}/thumb?w=360`,
      viewer,
    );
    expect(failed.status).toBe(204);
  });
});
