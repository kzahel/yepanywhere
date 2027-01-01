import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolResultMediaStore } from "../../src/media/ToolResultMediaStore.js";
import { encodeProjectId } from "../../src/projects/paths.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createToolResultMediaRoutes } from "../../src/routes/tool-result-media.js";

vi.mock("node:fs/promises", async (original) => {
  const files = await original<typeof import("node:fs/promises")>();
  return { ...files, open: vi.fn(files.open) };
});

const VIDEO = Buffer.alloc(1024 * 1024, 7);
VIDEO.write("ftypisom", 4, "ascii");

describe("stored tool-result media responses", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "yep-media-route-"));
  });
  afterEach(async () => {
    await rm(tempDir, { recursive: true });
  });

  async function serveVideo(preserve: boolean) {
    const projectPath = join(tempDir, "project");
    await mkdir(projectPath);
    const originalPath = join(projectPath, "clip.mp4");
    await writeFile(originalPath, VIDEO);
    const projectId = encodeProjectId(projectPath);
    const store = new ToolResultMediaStore({
      dataDir: join(tempDir, "data"),
      resolveSourcePath: async (path) => path,
    });
    const media = await store.capture(
      { originalPath, filename: "clip.mp4" },
      {
        provider: "codex",
        projectId,
        projectPath,
        getSessionId: () => "session",
      },
      "call",
      0,
      { preserve },
    );
    if (media.state !== "stored") throw new Error("Expected stored media");
    const routes = createToolResultMediaRoutes({
      store,
      scanner: {
        getProject: async () => ({ path: projectPath }),
      } as unknown as ProjectScanner,
    });
    vi.mocked(open).mockClear();
    return (init?: RequestInit) =>
      routes.request(
        `/projects/${projectId}/sessions/session/media/${media.id}`,
        init,
      );
  }
  const openedFile = async () => {
    const opened = vi.mocked(open).mock.results.at(-1);
    if (opened?.type !== "return") throw new Error("No file was opened");
    return await opened.value;
  };

  it.each([
    ["preserved file", true, "private, max-age=31536000, immutable"],
    ["transient handle", false, "private, no-store"],
  ])(
    "answers byte ranges of a %s with its headers",
    async (_name, preserve, cacheControl) => {
      const request = await serveVideo(preserve);
      const whole = await request();
      expect(whole.status).toBe(200);
      expect(Buffer.from(await whole.arrayBuffer()).equals(VIDEO)).toBe(true);

      const partial = await request({ headers: { Range: "bytes=4-11" } });
      expect(partial.status).toBe(206);
      expect(Object.fromEntries(partial.headers)).toEqual({
        "accept-ranges": "bytes",
        "cache-control": cacheControl,
        "content-length": "8",
        "content-range": `bytes 4-11/${VIDEO.length}`,
        "content-type": "video/mp4",
        "x-content-type-options": "nosniff",
      });
      expect(await partial.text()).toBe("ftypisom");

      const past = await request({
        headers: { Range: `bytes=${VIDEO.length}-` },
      });
      expect(past.status).toBe(416);

      const head = await request({ method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(String(VIDEO.length));
      expect(head.headers.get("accept-ranges")).toBe("bytes");
    },
  );

  it("stops reading and closes the file when the response is cancelled", async () => {
    const request = await serveVideo(true);
    const response = await request();
    const file = await openedFile();
    const read = vi.spyOn(file, "read");
    const reader = response.body?.getReader();
    await reader?.read();
    await reader?.cancel();
    await vi.waitFor(() => expect(file.fd).toBe(-1));
    expect(read.mock.calls.length).toBeLessThan(4);

    await request({ method: "HEAD" });
    expect((await openedFile()).fd).toBe(-1);
  });
});
