import type { HttpBindings } from "@hono/node-server";
import type { RelayResponse } from "@yep-anywhere/shared";
import type { Hono } from "hono";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { initFileAccess } from "../../src/middleware/file-access.js";
import { createConnectionState } from "../../src/routes/ws-relay-connection-lifecycle.js";
import {
  createSendFn,
  handleMessage,
  type RelayHandlerDeps,
} from "../../src/routes/ws-relay-handlers.js";
import { PublicShareService } from "../../src/services/PublicShareService.js";
import type { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { encodeProjectId } from "../../src/supervisor/types.js";
import { createApp } from "../setup/create-app.js";
import { ScriptedClaudeProvider } from "../support/scripted-provider.js";

const AT = "2026-12-01T00:00:00.000Z";
const MIB = 1024 * 1024;

// Public share reads use Linux descriptor-bound traversal and fail closed on
// other hosts.
const itLinux = it.skipIf(process.platform !== "linux");

async function shareSession() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ya-share-media-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const allowed = join(root, "captures");
  const refused = join(root, "elsewhere");
  const projectsDir = join(root, "claude");
  const native = join(projectsDir, project.replace(/[/\\:.]/g, "-"));
  for (const folder of [project, allowed, refused, native])
    await mkdir(folder, { recursive: true });

  // Larger than one relayed public-share response may be.
  const video = Buffer.alloc(9 * MIB);
  for (let at = 0; at < video.length; at += 4) video.writeUInt32LE(at, at);
  const paths = {
    video: join(allowed, "run one.mp4"),
    unlinked: join(allowed, "unlinked.mp4"),
    notes: join(allowed, "notes.txt"),
    refused: join(refused, "private.mp4"),
    embedded: join(allowed, "embedded.png"),
  };
  await writeFile(paths.video, video);
  for (const path of [paths.unlinked, paths.notes, paths.refused])
    await writeFile(path, "bytes");
  await writeFile(paths.embedded, "image");
  await writeFile(
    join(project, "report.md"),
    `![embedded](${paths.embedded})\n`,
  );

  const row = (uuid: string, type: string, text: string) =>
    `${JSON.stringify({
      type,
      uuid,
      parentUuid: null,
      sessionId: "shared",
      cwd: project,
      timestamp: AT,
      message: { role: type, content: [{ type: "text", text }] },
    })}\n`;
  await writeFile(
    join(native, "shared.jsonl"),
    row("u", "user", "Record it") +
      row(
        "a",
        "assistant",
        `[clip](<${paths.video}>), [notes](${paths.notes}), [other](${paths.refused}), [report](report.md)`,
      ),
  );

  const publicShareService = new PublicShareService({
    dataDir: join(root, "shares"),
  });
  await publicShareService.initialize();
  initFileAccess({
    envPaths: [allowed],
    uploadsDir: join(root, "uploads"),
    homeDir: root,
    tempPaths: [],
  });
  const { app } = createApp({
    provider: new ScriptedClaudeProvider(),
    projectsDir,
    publicShareService,
    serverSettingsService: {
      getSetting: (key: string) =>
        key === "publicSharesEnabled" ? true : undefined,
      getSettings: () => ({ hostProcessObservabilityEnabled: false }),
      onSettingsChanged: () => () => {},
    } as unknown as ServerSettingsService,
  });
  const { secret } = await publicShareService.createShare({
    mode: "live",
    title: "Captures",
    source: {
      projectId: encodeProjectId(project),
      sessionId: "shared",
      provider: "claude",
    },
  });
  const rawPath = (path: string) =>
    `/public-api/shares/${secret}/files/raw?path=${encodeURIComponent(path)}`;
  const read = (path: string, headers: Record<string, string> = {}) =>
    app.request(rawPath(path), { headers });
  return { app, paths, rawPath, read, video };
}

itLinux(
  "serves media outside the project only when shown, allowed and media",
  async () => {
    const { paths, read, video } = await shareSession();
    const shown = await read(paths.video);
    expect(shown.status).toBe(200);
    expect(shown.headers.get("content-type")).toBe("video/mp4");
    expect(Number(shown.headers.get("content-length"))).toBe(video.length);
    await shown.body?.cancel();

    // Linked and allowed, but not media: refused as before.
    const notes = await read(paths.notes);
    expect(notes.status).toBe(400);
    await expect(notes.json()).resolves.toEqual({ error: "Invalid file path" });
    // Allowed media that the transcript never shows.
    expect((await read(paths.unlinked)).status).toBe(404);
    // Shown media outside the folders the owner allows.
    expect((await read(paths.refused)).status).toBe(404);
    // Media only an in-project document embeds.
    expect((await read(paths.embedded)).status).toBe(404);
  },
);

itLinux("answers a player's ranges for a share's media", async () => {
  const { paths, read, video } = await shareSession();
  const middle = await read(paths.video, { Range: "bytes=4000000-4000999" });
  expect(middle.status).toBe(206);
  expect(middle.headers.get("content-range")).toBe(
    `bytes 4000000-4000999/${video.length}`,
  );
  expect(middle.headers.get("accept-ranges")).toBe("bytes");
  expect(middle.headers.get("content-length")).toBe("1000");
  expect(Buffer.from(await middle.arrayBuffer())).toEqual(
    video.subarray(4_000_000, 4_001_000),
  );

  // A stale If-Range asks for the whole current file instead.
  const stale = await read(paths.video, {
    Range: "bytes=0-9",
    "If-Range": "Thu, 01 Jan 1970 00:00:00 GMT",
  });
  expect(stale.status).toBe(200);
  await stale.body?.cancel();
  expect((await read(paths.video, { Range: "bytes=99999999-" })).status).toBe(
    416,
  );
});

itLinux(
  "relays ranges of a file too large for one public response",
  async () => {
    const { app, paths, rawPath, video } = await shareSession();
    const state = createConnectionState();
    state.connectionPolicy = "srp_required";
    const ask = async (headers: Record<string, string>) => {
      const ws = { send: vi.fn(), close: vi.fn() };
      await handleMessage(
        ws,
        new Map(),
        new Map(),
        state,
        createSendFn(ws, state),
        JSON.stringify({
          type: "request",
          id: "r",
          method: "GET",
          path: rawPath(paths.video),
          headers,
        }),
        {
          app: app as Hono<{ Bindings: HttpBindings }>,
          baseUrl: "http://localhost",
          supervisor: {},
          eventBus: {},
          uploadManager: {},
        } as unknown as RelayHandlerDeps,
        {},
      );
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalledTimes(1));
      expect(ws.close).not.toHaveBeenCalled();
      return JSON.parse(String(ws.send.mock.calls[0]?.[0])) as RelayResponse;
    };

    const whole = await ask({});
    expect(whole.status).toBe(413);

    const start = 8 * MIB;
    const part = await ask({ Range: `bytes=${start}-${video.length + MIB}` });
    expect(part.status).toBe(206);
    expect(part.headers).toMatchObject({
      "content-type": "video/mp4",
      "content-range": `bytes ${start}-${video.length - 1}/${video.length}`,
      "accept-ranges": "bytes",
      "content-length": String(MIB),
    });
    const { data } = part.body as { data: string };
    expect(Buffer.from(data, "base64").equals(video.subarray(start))).toBe(
      true,
    );
  },
);
