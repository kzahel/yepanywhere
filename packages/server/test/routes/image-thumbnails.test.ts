import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactServer } from "../../src/artifacts/ArtifactServer.js";
import {
  createMediaThumbnailService,
  type MediaThumbnailService,
} from "../../src/media/MediaThumbnailService.js";
import { ToolResultMediaStore } from "../../src/media/ToolResultMediaStore.js";
import { initFileAccess } from "../../src/middleware/file-access.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createLocalImageRoutes } from "../../src/routes/local-image.js";
import { createSessionLocalFileRoutes } from "../../src/routes/session-local-files.js";
import { createToolResultMediaRoutes } from "../../src/routes/tool-result-media.js";
import { createUploadRoutes } from "../../src/routes/upload.js";
import { ProjectStoragePolicy } from "../../src/projects/projectStoragePolicy.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { createApp } from "../setup/create-app.js";

const GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 2"/>';

function image(background = "#2b6cb0", width = 1000) {
  return sharp({
    create: { width, height: width / 2, channels: 3, background },
  });
}

describe("?w= thumbnails on image routes", () => {
  let root: string;
  let projectPath: string;
  let projectId: ReturnType<typeof toUrlProjectId>;
  let storage: ProjectStoragePolicy;
  let store: ToolResultMediaStore;
  let thumbnails: MediaThumbnailService;
  let app: Hono;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "image-thumbs-"));
    projectPath = join(root, "project");
    projectId = toUrlProjectId(projectPath);
    await mkdir(projectPath);
    const dataDir = join(root, "data");
    storage = new ProjectStoragePolicy({ dataDir, getMode: () => "app-data" });
    store = new ToolResultMediaStore({ dataDir, storagePolicy: storage });
    thumbnails = createMediaThumbnailService(dataDir);
    const project = async (id: string) =>
      id === projectId ? { path: projectPath } : null;
    const scanner = {
      getProject: project,
      getOrCreateProject: project,
      listProjects: async () => [],
    } as unknown as ProjectScanner;
    const allowedPaths = () => [projectPath];
    app = new Hono();
    app.route(
      "/local-image",
      createLocalImageRoutes({ allowedPaths, thumbnails }),
    );
    app.route(
      "/",
      createSessionLocalFileRoutes({
        allowedPaths,
        includeProjects: () => false,
        scanner,
        // Stands in for a sandbox whose /tmp is a private directory.
        scope: async (_c, path) =>
          path.startsWith("/tmp/private/")
            ? {
                hostPath: join(projectPath, path.slice("/tmp/private/".length)),
                allowedPaths,
                includeProjects: () => false,
              }
            : { error: "Outside this session", status: 404 },
        artifactServer: {} as ArtifactServer,
        thumbnails,
      }),
    );
    app.route("/", createToolResultMediaRoutes({ scanner, store, thumbnails }));
    app.route(
      "/",
      createUploadRoutes({
        scanner,
        upgradeWebSocket: () => async () => new Response(),
        storagePolicy: storage,
        thumbnails,
      }),
    );
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  async function writeUpload(name: string, bytes: Buffer | string) {
    const directory = storage.writePath(projectPath, "attachments", "session");
    await mkdir(directory, { recursive: true });
    const filename = `${randomUUID()}_${name}`;
    await writeFile(join(directory, filename), bytes);
    return `/projects/${projectId}/sessions/session/upload/${filename}`;
  }

  async function capture(
    bytes: Buffer,
    mimeType = "image/png",
    preserve = false,
  ) {
    const media = await store.capture(
      { dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}` },
      {
        provider: "claude",
        projectId,
        projectPath,
        getSessionId: () => "session",
      },
      "call",
      0,
      { preserve },
    );
    if (media.state !== "stored") throw new Error("Expected stored media");
    return `/projects/${projectId}/sessions/session/media/${media.id}`;
  }

  const localImage = (path: string) =>
    `/local-image?path=${encodeURIComponent(path)}`;

  /** Writes one original and returns the URL that serves it on each route. */
  const urls = {
    "local-image": async (name: string, bytes: Buffer) => {
      await writeFile(join(projectPath, name), bytes);
      return localImage(join(projectPath, name));
    },
    "session local-image": async (name: string, bytes: Buffer) => {
      await writeFile(join(projectPath, name), bytes);
      return `/sessions/session${localImage(`/tmp/private/${name}`)}`;
    },
    "tool-result media": (_name: string, bytes: Buffer) => capture(bytes),
    upload: writeUpload,
  };
  const withWidth = (url: string, width: number | string) =>
    `${url}${url.includes("?") ? "&" : "?"}w=${width}`;

  it.each(Object.entries(urls))(
    "resizes, revalidates and caches on the %s route",
    async (_route, write) => {
      const original = await image().png().toBuffer();
      const url = await write("shot.png", original);
      const response = await app.request(withWidth(url, 720));
      expect(response.status).toBe(200);
      expect(response.headers.get("X-Yep-Thumbnail")).toBe("1");
      expect(response.headers.get("Content-Type")).toBe("image/webp");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(await sharp(bytes).metadata()).toMatchObject({
        format: "webp",
        width: 720,
        height: 360,
      });

      const etag = response.headers.get("ETag")!;
      expect(etag).toMatch(/^"/);
      const current = await app.request(withWidth(url, 720), {
        headers: { "If-None-Match": etag },
      });
      expect(current.status).toBe(304);
      expect(current.headers.get("ETag")).toBe(etag);

      expect((await thumbnails.stats()).thumbnailCount).toBe(1);
      await app.request(withWidth(url, 700));
      expect((await thumbnails.stats()).thumbnailCount).toBe(1);
      await app.request(withWidth(url, 480));
      expect((await thumbnails.stats()).thumbnailCount).toBe(2);

      for (const plain of [url, withWidth(url, 0), withWidth(url, "wide")]) {
        const full = await app.request(plain);
        expect(full.headers.get("X-Yep-Thumbnail")).toBeNull();
        expect(Buffer.from(await full.arrayBuffer())).toEqual(original);
      }
    },
  );

  it.each(["local-image", "session local-image", "upload"] as const)(
    "serves SVG, GIF and undecodable originals unresized on the %s route",
    async (route) => {
      for (const [name, bytes] of [
        ["figure.svg", Buffer.from(SVG)],
        ["loop.gif", GIF],
        ["broken.png", Buffer.from("not a png")],
      ] as const) {
        const url = await urls[route](name, bytes);
        const response = await app.request(withWidth(url, 480));
        expect(response.status).toBe(200);
        expect(response.headers.get("X-Yep-Thumbnail")).toBeNull();
        expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
        // An SVG keeps the headers that stop it running as a document.
        expect(response.headers.has("Content-Security-Policy")).toBe(
          name === "figure.svg",
        );
        expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
      }
      expect((await thumbnails.stats()).thumbnailCount).toBe(0);
    },
  );

  it("keeps animated images animated", async () => {
    const frames = await sharp(
      await Promise.all(
        ["red", "blue"].map((color) => image(color, 100).png().toBuffer()),
      ),
      { join: { animated: true } },
    )
      .webp()
      .toBuffer();
    for (const url of [
      await capture(GIF, "image/gif"),
      await capture(frames, "image/webp"),
      await writeUpload("loop.webp", frames),
    ]) {
      const response = await app.request(withWidth(url, 480));
      expect(response.status).toBe(200);
      expect(response.headers.get("X-Yep-Thumbnail")).toBeNull();
    }
  });

  it("renders an edited file again", async () => {
    const path = join(projectPath, "plot.png");
    await writeFile(path, await image("red").png().toBuffer());
    const url = withWidth(localImage(path), 480);
    const before = await app.request(url);
    expect(before.headers.get("Cache-Control")).toBe("private, no-cache");
    await writeFile(path, await image("blue", 1200).png().toBuffer());
    const after = await app.request(url, {
      headers: { "If-None-Match": before.headers.get("ETag")! },
    });
    expect(after.status).toBe(200);
    expect(after.headers.get("ETag")).not.toBe(before.headers.get("ETag"));
  });

  it("authorizes every request, cached thumbnails included", async () => {
    const outside = join(root, "outside.png");
    const bytes = await image().png().toBuffer();
    await writeFile(outside, bytes);
    expect(
      (await app.request(withWidth(localImage(outside), 480))).status,
    ).toBe(403);
    expect(
      (
        await app.request(
          `/sessions/session${withWidth(localImage(outside), 480)}`,
        )
      ).status,
    ).toBe(404);

    const url = await capture(bytes);
    expect((await app.request(withWidth(url, 480))).status).toBe(200);
    const otherProject = toUrlProjectId(join(root, "other"));
    for (const other of [
      url.replace("/sessions/session/", "/sessions/other/"),
      url.replace(projectId, otherProject),
    ])
      expect((await app.request(withWidth(other, 480))).status).toBe(404);
  });

  it("stops serving a cached tool-result thumbnail once its handle expires", async () => {
    const url = withWidth(await capture(await image().png().toBuffer()), 480);
    const first = await app.request(url);
    expect(first.status).toBe(200);
    // A transient handle can disappear, so nothing may keep its image.
    expect(first.headers.get("Cache-Control")).toBe("private, no-store");
    const current = { "If-None-Match": first.headers.get("ETag")! };
    const again = await app.request(url, { headers: current });
    expect(again.status).toBe(304);
    expect(again.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await thumbnails.stats()).thumbnailCount).toBe(1);

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60 * 1000);
    expect((await app.request(url)).status).toBe(404);
    expect((await app.request(url, { headers: current })).status).toBe(404);
  });

  it("caches a preserved tool-result thumbnail until its record is gone", async () => {
    const url = withWidth(
      await capture(await image().png().toBuffer(), "image/png", true),
      480,
    );
    const response = await app.request(url);
    expect(response.headers.get("X-Yep-Thumbnail")).toBe("1");
    expect(response.headers.get("Cache-Control")).toBe(
      "private, max-age=86400",
    );
    await rm(storage.writePath(projectPath, "tool-results"), {
      recursive: true,
    });
    expect((await app.request(url)).status).toBe(404);
  });

  it.skipIf(process.platform === "win32").each(["file", "directory"])(
    "refuses an upload reached through a symlinked %s",
    async (kind) => {
      const bytes = await image().png().toBuffer();
      const filename = `${randomUUID()}_shot.png`;
      const outside = join(root, "outside");
      await mkdir(outside);
      await writeFile(join(outside, filename), bytes);
      const legacy = join(projectPath, ".attachments");
      await mkdir(legacy);
      if (kind === "directory") await symlink(outside, join(legacy, "session"));
      else {
        await mkdir(join(legacy, "session"));
        await symlink(
          join(outside, filename),
          join(legacy, "session", filename),
        );
      }
      const url = `/projects/${projectId}/sessions/session/upload/${filename}`;
      expect((await app.request(url)).status).toBe(404);
      expect((await app.request(withWidth(url, 480))).status).toBe(404);
      expect((await thumbnails.stats()).thumbnailCount).toBe(0);

      await rm(join(legacy, "session"), { recursive: true });
      await mkdir(join(legacy, "session"));
      await writeFile(join(legacy, "session", filename), bytes);
      expect((await app.request(url)).status).toBe(200);
      expect((await app.request(withWidth(url, 480))).status).toBe(200);
    },
  );

  it("renders a replaced upload again and reports a deleted one", async () => {
    const url = withWidth(
      await writeUpload("shot.png", await image("red").png().toBuffer()),
      480,
    );
    const before = await app.request(url);
    expect(before.headers.get("Cache-Control")).toBe("private, no-cache");
    const headers = { "If-None-Match": before.headers.get("ETag")! };
    const file = join(
      storage.writePath(projectPath, "attachments", "session"),
      url.split("/").at(-1)!.split("?")[0]!,
    );
    await writeFile(file, await image("blue", 1200).png().toBuffer());
    expect((await app.request(url, { headers })).status).toBe(200);
    await rm(file);
    expect((await app.request(url, { headers })).status).toBe(404);
  });

  it("answers a wildcard If-None-Match as a thumbnail only when it has one", async () => {
    const headers = { "If-None-Match": "*" };
    const request = async (name: string, bytes: Buffer) =>
      app.request(withWidth(await urls["local-image"](name, bytes), 480), {
        headers,
      });
    const thumb = await request("shot.png", await image().png().toBuffer());
    expect(thumb.status).toBe(304);
    expect(thumb.headers.get("X-Yep-Thumbnail")).toBe("1");
    // The original answers for itself, with its own weak validator.
    const original = await request("broken.png", Buffer.from("not a png"));
    expect(original.status).toBe(304);
    expect(original.headers.get("X-Yep-Thumbnail")).toBeNull();
    expect(original.headers.get("ETag")).toMatch(/^W\//);
  });

  it("does not resize the original a Rendez attachment asks for", async () => {
    const path = join(projectPath, "photo.png");
    await writeFile(path, await image().png().toBuffer());
    const response = await app.request(
      `${withWidth(localImage(path), 480)}&rendezOriginal=1`,
    );
    expect(response.headers.get("X-Yep-Thumbnail")).toBeNull();
  });
});

it("serves, counts and clears thumbnails in an app whose gallery is disabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "image-thumbs-app-"));
  initFileAccess({
    uploadsDir: root,
    homeDir: root,
    tempPaths: [],
    envPaths: null,
  });
  const settings = new ServerSettingsService({ dataDir: root });
  await settings.initialize();
  const instance = createApp({
    dataDir: root,
    getCatalogFamilies: () => [],
    serverSettingsService: settings,
  });
  const headers = { "X-Yep-Anywhere": "true" };
  try {
    const path = join(root, "shot.png");
    await writeFile(path, await image().png().toBuffer());
    expect(settings.getSettings().mediaGallery?.enabled ?? false).toBe(false);
    const status = async () =>
      (await instance.app.request("/api/media/status", { headers })).json();
    const thumb = await instance.app.request(
      `/api/local-image?path=${encodeURIComponent(path)}&w=480`,
      { headers },
    );
    expect(thumb.status).toBe(200);
    expect(thumb.headers.get("X-Yep-Thumbnail")).toBe("1");
    expect(await status()).toMatchObject({ cache: { thumbnailCount: 1 } });
    const cleared = await instance.app.request("/api/media/cache", {
      method: "DELETE",
      headers,
    });
    expect(await cleared.json()).toMatchObject({ clearedThumbnails: 1 });
    expect(await status()).toMatchObject({ cache: { thumbnailCount: 0 } });
  } finally {
    await instance.disposeSessionReaders();
    await rm(root, { recursive: true, force: true });
  }
});
