import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { HttpBindings } from "@hono/node-server";
import {
  type RelayRequest,
  type RemoteClientMessage,
  type YepMessage,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { DEFAULT_MEDIA_GALLERY_SETTINGS } from "@yep-anywhere/shared/media-gallery";
import { Hono } from "hono";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import {
  PRINCIPAL_VARIABLE,
  type Principal,
  SUPERUSER,
} from "../../src/auth/principal.js";
import { encryptToBinaryEnvelopeWithCompression } from "../../src/crypto/index.js";
import { MediaIndexService } from "../../src/media/MediaIndexService.js";
import { MediaIndexStore } from "../../src/media/MediaIndexStore.js";
import { MediaThumbnailService } from "../../src/media/MediaThumbnailService.js";
import { ToolResultMediaStore } from "../../src/media/ToolResultMediaStore.js";
import { readLocatedMedia } from "../../src/media/media-index-extraction.js";
import { ProjectStoragePolicy } from "../../src/projects/projectStoragePolicy.js";
import { createMediaGalleryRoutes } from "../../src/routes/media-gallery.js";
import type { SendFn } from "../../src/routes/ws-relay-connection-state.js";
import {
  cleanupConnectionState,
  createConnectionState,
} from "../../src/routes/ws-relay-connection-lifecycle.js";
import {
  type RelayHandlerDeps,
  handleMessage,
} from "../../src/routes/ws-relay-handlers.js";
import { openCacheDatabase } from "../../src/storage/cache-sqlite.js";

vi.mock("sharp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("sharp")>();
  return { ...actual, default: vi.fn(actual.default) };
});

vi.mock(
  "../../src/media/media-index-extraction.js",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../src/media/media-index-extraction.js")
    >()),
    readLocatedMedia: vi.fn(),
  }),
);

function connect(
  app: RelayHandlerDeps["app"],
  mode: "relay" | "direct" = "relay",
) {
  const state = createConnectionState({ transport: mode });
  state.authState = "authenticated";
  state.connectionPolicy =
    mode === "relay" ? "srp_required" : "local_cookie_trusted";
  const key = new Uint8Array(32).fill(7);
  if (mode === "relay") {
    state.sessionKey = key;
    state.username = "alice";
    state.srpPrincipal = { kind: "limited" };
    state.requiresEncryptedMessages = true;
    state.connectionMode = "srp";
  }

  const frames: YepMessage[] = [];
  const ws = { close: vi.fn(), send: vi.fn() };
  const send: SendFn = (message) => {
    frames.push(message);
  };
  if (mode === "relay") send.sendResponseChunk = vi.fn(() => true);
  const subscriptions = new Map();
  const uploads = new Map();
  let seq = 0;
  const handle = (message: unknown, encrypted: boolean) =>
    handleMessage(
      ws,
      subscriptions,
      uploads,
      state,
      send,
      encrypted
        ? encryptToBinaryEnvelopeWithCompression(
            JSON.stringify({ seq: seq++, msg: message }),
            key,
            false,
          )
        : JSON.stringify(message),
      { app, baseUrl: "http://localhost" } as RelayHandlerDeps,
      { isBinary: encrypted },
    );
  const receive = (message: RemoteClientMessage) =>
    handle(message, mode === "relay");
  return {
    close: ws.close,
    frames,
    receive,
    raw: (message: unknown) => handle(message, mode === "relay"),
    request: (
      id: string,
      path: string,
      method: RelayRequest["method"] = "GET",
    ) => receive({ type: "request", id, method, path }),
    cancel: (id: string) => receive({ type: "request_cancel", id }),
    cleanup: () => cleanupConnectionState(state),
  };
}

it("removes an abandoned gallery thumbnail from the render queue over encrypted relay", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "relay-cancel-"));
  const database = openCacheDatabase({ dataDir });
  const releaseRenders = Promise.withResolvers<void>();
  const bothSlotsBusy = Promise.withResolvers<void>();
  const thumbnails = new MediaThumbnailService(dataDir);
  const running: Promise<unknown>[] = [];
  const app = new Hono<{ Bindings: HttpBindings }>();
  const connection = connect(app);
  try {
    const projectId = toUrlProjectId(dataDir);
    const session = {
      sessionId: "session-a",
      provider: "claude",
      projectId,
    } as const;
    const media = new ToolResultMediaStore({ dataDir });
    const store = new MediaIndexStore(database);
    const index = new MediaIndexService(store, {
      getSettings: () => ({ ...DEFAULT_MEDIA_GALLERY_SETTINGS, enabled: true }),
      transient: media,
      changes: async () => ({
        mark: { catalogEpoch: "test", catalogGeneration: 1 },
        full: true,
        rows: [[session.sessionId, session]],
        removed: [],
      }),
      discovering: () => false,
      live: () => [],
      segments: async () => [],
    });
    const mediaId = "a".repeat(64);
    store.writeLive([
      {
        ...session,
        id: mediaId,
        timestampMs: 0,
        mediaKind: "image",
        sourceKind: "tool_result",
        role: "tool",
        label: "Queued image",
        messageId: "queued-message",
        mimeType: "image/png",
        dedupKey: mediaId,
        sourceLocator: {
          path: join(dataDir, "transcript.jsonl"),
          offset: 0,
          byteLength: 100,
          inline: { index: 0, contentHash: mediaId },
        },
      },
    ]);

    const routeFinished = Promise.withResolvers<void>();
    const gallery = new Hono<{
      Variables: Record<typeof PRINCIPAL_VARIABLE, Principal>;
    }>();
    gallery.use("*", async (c, next) => {
      c.set(PRINCIPAL_VARIABLE, SUPERUSER);
      await next();
      routeFinished.resolve();
    });
    gallery.route(
      "/",
      createMediaGalleryRoutes({
        index,
        thumbnails,
        media,
        sessionAccess: {
          resolve: async () => ({
            projectId,
            provider: session.provider,
            lastActivityMs: null,
            createdByUser: undefined,
            sandboxed: false,
          }),
        },
        hiddenProjects: async () => new Set(),
        scanner: { listProjects: async () => [] },
        storagePolicy: new ProjectStoragePolicy({
          dataDir,
          getMode: () => "app-data",
        }),
        scope: () => {
          throw new Error("Expected inline media");
        },
      }),
    );

    app.route("/api", gallery);

    const original = await sharp({
      create: { width: 10, height: 10, channels: 3, background: "red" },
    })
      .png()
      .toBuffer();
    const abandonedOriginal = await sharp({
      create: { width: 10, height: 10, channels: 3, background: "blue" },
    })
      .png()
      .toBuffer();
    vi.mocked(sharp).mockClear();
    const readOriginal = vi.fn(async () => {
      if (readOriginal.mock.calls.length === 2) bothSlotsBusy.resolve();
      await releaseRenders.promise;
      return original;
    });
    vi.mocked(readLocatedMedia).mockResolvedValue({
      bytes: abandonedOriginal,
      contentHash: mediaId,
      mimeType: "image/png",
      extension: "png",
    });
    for (const validator of ["first", "second"]) {
      running.push(thumbnails.get(validator, 320, "image/png", readOriginal));
    }
    await bothSlotsBusy.promise;
    await connection.receive({
      type: "request",
      id: "queued",
      path: `/api/media/${mediaId}/thumb?w=320`,
      method: "GET",
      stream: true,
    });
    const { waiting } = thumbnails as unknown as { waiting: Set<unknown> };
    await vi.waitFor(() => expect(waiting.size).toBe(1));

    await connection.cancel("queued");
    expect(waiting.size).toBe(0);
    await routeFinished.promise;
    releaseRenders.resolve();
    expect(await Promise.all(running)).toEqual([
      expect.objectContaining({ bytes: expect.any(Buffer) }),
      expect.objectContaining({ bytes: expect.any(Buffer) }),
    ]);
    expect(readLocatedMedia).not.toHaveBeenCalled();
    expect(sharp).not.toHaveBeenCalledWith(
      abandonedOriginal,
      expect.anything(),
    );
    expect(connection.frames).toEqual([]);
    expect(connection.close).not.toHaveBeenCalled();
  } finally {
    connection.cleanup();
    releaseRenders.resolve();
    await Promise.allSettled(running);
    await setImmediate();
    database.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("cancels buffered POST reads and ignores invalid, duplicate, and late cancels", async () => {
  const app = new Hono<{ Bindings: HttpBindings }>();
  const pullStarted = Promise.withResolvers<AbortSignal>();
  const cancelRead = vi.fn();
  app.post(
    "/api/preview",
    (c) =>
      new Response(
        new ReadableStream(
          {
            pull() {
              pullStarted.resolve(c.req.raw.signal);
            },
            cancel: cancelRead,
          },
          { highWaterMark: 0 },
        ),
      ),
  );
  app.get("/api/ready", (c) => c.json({ ready: true }));
  const connection = connect(app);
  try {
    await connection.request("preview", "/api/preview", "POST");
    const signal = await pullStarted.promise;
    await connection.raw({ type: "request_cancel", id: "" });
    await connection.raw({ type: "request_cancel", id: "x".repeat(257) });
    await connection.raw({ type: "request_cancel", id: 1 });
    await connection.cancel("unknown");
    expect(signal.aborted).toBe(false);

    await connection.cancel("preview");
    await connection.cancel("preview");
    expect(signal.aborted).toBe(true);
    expect(cancelRead).toHaveBeenCalledTimes(1);

    await connection.request("ready", "/api/ready");
    await vi.waitFor(() =>
      expect(connection.frames).toEqual([
        expect.objectContaining({ type: "response", id: "ready", status: 200 }),
      ]),
    );
    await connection.cancel("ready");
    await connection.cancel("preview");
    expect(connection.frames).toHaveLength(1);
    expect(connection.close).not.toHaveBeenCalled();
  } finally {
    connection.cleanup();
  }
});

it("aborts only the active requests owned by the closed logical connection", async () => {
  const app = new Hono<{ Bindings: HttpBindings }>();
  const active: AbortSignal[] = [];
  const stop = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  app.get("/api/read", async (c) => {
    const signal = c.req.raw.signal;
    active.push(signal);
    await Promise.race([
      finish.promise,
      new Promise<void>((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            stop.resolve();
            reject(signal.reason);
          },
          { once: true },
        ),
      ),
    ]);
    return c.json({ done: true });
  });
  // Keep Hono's normal error-to-response boundary without logging an expected abort.
  app.onError((error, c) => {
    if (!c.req.raw.signal.aborted) throw error;
    return c.body(null, 500);
  });
  const first = connect(app, "direct");
  const other = connect(app);
  try {
    await first.request("same-id", "/api/read");
    await other.request("same-id", "/api/read");
    expect(active).toHaveLength(2);
    first.cleanup();
    expect(active.map((signal) => signal.aborted)).toEqual([true, false]);
    await stop.promise;
    finish.resolve();
    await vi.waitFor(() =>
      expect(other.frames).toEqual([
        expect.objectContaining({
          type: "response",
          id: "same-id",
          status: 200,
        }),
      ]),
    );
    expect(first.frames).toEqual([]);
  } finally {
    first.cleanup();
    other.cleanup();
    finish.resolve();
  }
});

it("reuses a slot only after one of 256 active requests settles", async () => {
  const app = new Hono<{ Bindings: HttpBindings }>();
  const first = Promise.withResolvers<void>();
  const others = Promise.withResolvers<void>();
  const read = vi.fn();
  app.get("/api/read/:slot", async (c) => {
    const slot = c.req.param("slot");
    read(slot);
    if (slot === "first") await first.promise;
    else if (slot === "held") await others.promise;
    return c.json({ slot });
  });
  const connection = connect(app, "direct");
  try {
    await connection.request("first", "/api/read/first");
    for (let i = 1; i < 256; i++)
      await connection.request(`held-${i}`, "/api/read/held");
    expect(read).toHaveBeenCalledTimes(256);

    // This route keeps its slot until it settles even when its signal aborts.
    await connection.cancel("first");
    await connection.request("overflow", "/api/read/overflow");
    expect(connection.frames).toEqual([
      expect.objectContaining({
        type: "response",
        id: "overflow",
        status: 503,
      }),
    ]);
    expect(read).toHaveBeenCalledTimes(256);

    first.resolve();
    await setImmediate();
    await connection.request("replacement", "/api/read/replacement");
    await vi.waitFor(() =>
      expect(connection.frames).toEqual([
        expect.objectContaining({
          type: "response",
          id: "overflow",
          status: 503,
        }),
        expect.objectContaining({
          type: "response",
          id: "replacement",
          status: 200,
        }),
      ]),
    );
    expect(read).toHaveBeenCalledTimes(257);
  } finally {
    connection.cleanup();
    first.resolve();
    others.resolve();
    await setImmediate();
  }
});

it("keeps the original owner when a second active request uses the same ID", async () => {
  const app = new Hono<{ Bindings: HttpBindings }>();
  const finish = Promise.withResolvers<void>();
  const read = vi.fn();
  app.get("/api/read/:value", async (c) => {
    const value = c.req.param("value");
    read(value);
    await finish.promise;
    return c.json({ value });
  });
  const connection = connect(app);
  try {
    await connection.request("same-id", "/api/read/first");
    await connection.request("same-id", "/api/read/duplicate");
    expect(read.mock.calls).toEqual([["first"]]);
    expect(connection.frames).toEqual([]);

    finish.resolve();
    await vi.waitFor(() =>
      expect(connection.frames).toEqual([
        expect.objectContaining({
          type: "response",
          id: "same-id",
          status: 200,
          body: { value: "first" },
        }),
      ]),
    );
    expect(connection.close).not.toHaveBeenCalled();
  } finally {
    connection.cleanup();
    finish.resolve();
  }
});

it("returns a 500 for a route error without cancellation", async () => {
  const app = new Hono<{ Bindings: HttpBindings }>();
  const failure = new Error("fixture route failed");
  app.get("/api/fail", () => {
    throw failure;
  });
  app.onError((error) => {
    throw error;
  });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const connection = connect(app);
  try {
    await connection.request("failed", "/api/fail");
    await vi.waitFor(() =>
      expect(connection.frames).toEqual([
        expect.objectContaining({
          type: "response",
          id: "failed",
          status: 500,
          body: { error: "Internal server error" },
        }),
      ]),
    );
    expect(logged).toHaveBeenCalledWith("[WS Relay] Request error:", failure);
    expect(connection.close).not.toHaveBeenCalled();
  } finally {
    connection.cleanup();
    logged.mockRestore();
  }
});
