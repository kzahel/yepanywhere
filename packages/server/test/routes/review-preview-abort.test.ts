import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { type ServerType, serve } from "@hono/node-server";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { ReviewCommentService } from "../../src/review/ReviewCommentService.js";
import type { ReviewSessionLauncher } from "../../src/review/reviewSessionLauncher.js";
import { createReviewCommentsRoutes } from "../../src/routes/review-comments.js";

const ANCHOR_COUNT = 20;
/** `relocateAnchors` runs this many anchors at once. */
const CONCURRENT_BLAMES = 8;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The stand-in `git` is a shell script, so the blames are real child processes
// that stay in flight until the test releases them.
describe.skipIf(process.platform === "win32")(
  "review routes when the client disconnects",
  () => {
    let root: string;
    let projectPath: string;
    let blameLog: string;
    let releaseFile: string;
    let service: ReviewCommentService;
    let server: ServerType;
    let baseUrl: string;
    let commentIds: string[];
    /** The route's own view of the request the client abandoned. */
    let handled: { signal: AbortSignal; response: Promise<Response> } | null;
    const startReviewSession = vi.fn(async () => ({ sessionId: "new-sess" }));

    const blamePids = async () =>
      existsSync(blameLog)
        ? (await readFile(blameLog, "utf-8")).trim().split("\n").map(Number)
        : [];

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "yep-review-abort-"));
      projectPath = join(root, "project");
      const binPath = join(root, "bin");
      blameLog = join(root, "blames");
      releaseFile = join(root, "release");
      await mkdir(projectPath);
      await mkdir(binPath);
      const originalPath = process.env.PATH ?? "";
      const git = join(binPath, "git");
      await writeFile(
        git,
        `#!/bin/sh
case " $* " in
  *" blame "*) ;;
  *) PATH="$YA_TEST_ORIGINAL_PATH" exec git "$@" ;;
esac
echo $$ >> "$YA_TEST_BLAME_LOG"
while [ -e "$YA_TEST_BLAME_LOG" ] && [ ! -e "$YA_TEST_BLAME_RELEASE" ]; do sleep 0.02; done
`,
      );
      await chmod(git, 0o755);
      vi.stubEnv("YA_TEST_ORIGINAL_PATH", originalPath);
      vi.stubEnv("YA_TEST_BLAME_LOG", blameLog);
      vi.stubEnv("YA_TEST_BLAME_RELEASE", releaseFile);
      vi.stubEnv("PATH", `${binPath}${delimiter}${originalPath}`);

      service = new ReviewCommentService();
      const lines = Array.from(
        { length: ANCHOR_COUNT },
        (_, index) => `const value${index} = ${index};`,
      );
      await writeFile(join(projectPath, "a.ts"), `${lines.join("\n")}\n`);
      commentIds = [];
      for (const [index, snippet] of lines.entries()) {
        const comment = await service.addComment(projectPath, {
          anchor: {
            path: "a.ts",
            revision: { kind: "uncommitted", savedAt: "2026-07-26T00:00:00Z" },
            side: "new",
            oldLine: null,
            newLine: index + 1,
            snippet,
          },
          text: `comment ${index}`,
        });
        commentIds.push(comment.id);
      }

      const routes = createReviewCommentsRoutes({
        scanner: {
          getProject: async () => ({ path: projectPath }),
        } as unknown as ProjectScanner,
        service,
        launcher: { startReviewSession } as unknown as ReviewSessionLauncher,
      });
      handled = null;
      server = serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request) => {
          const response = Promise.resolve(routes.fetch(request));
          handled = { signal: request.signal, response };
          return response;
        },
      });
      if (!server.listening) await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${port}/${toUrlProjectId(projectPath)}`;
    });

    afterEach(async () => {
      await writeFile(releaseFile, "");
      await new Promise((resolve) => server.close(resolve));
      vi.unstubAllEnvs();
      vi.clearAllMocks();
      await rm(root, { recursive: true, force: true });
    });

    /** Post, wait for `blames` children to be in flight, then disconnect. */
    async function abandon(path: string, blames: number, body?: unknown) {
      const client = new AbortController();
      const reply = fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: client.signal,
      });
      const refused = expect(reply).rejects.toMatchObject({
        name: "AbortError",
      });
      await vi.waitFor(
        async () => expect(await blamePids()).toHaveLength(blames),
        { timeout: 4000 },
      );
      const pids = await blamePids();
      expect(pids.every(isRunning)).toBe(true);
      client.abort();
      await refused;
      await vi.waitFor(() => expect(handled?.signal.aborted).toBe(true));
      return pids;
    }

    it("stops a preview's blames and starts no further anchor", async () => {
      const pids = await abandon("/review/preview", CONCURRENT_BLAMES);

      // Well inside the five-second blame timeout, which would otherwise end
      // these children and hand their workers the next anchors.
      await vi.waitFor(() => expect(pids.filter(isRunning)).toEqual([]), {
        timeout: 4000,
      });
      expect((await handled?.response)?.status).toBe(499);

      // Work avoided: 12 of the 20 anchors never reached a blame.
      expect(await blamePids()).toEqual(pids);
      expect(await service.listPending(projectPath)).toHaveLength(ANCHOR_COUNT);
    });

    it("finishes an accepted submission without its client", async () => {
      const include = commentIds.slice(0, 2);
      const pids = await abandon("/review/submit", include.length, {
        include,
        target: "new",
      });

      expect(pids.every(isRunning)).toBe(true);
      expect(startReviewSession).not.toHaveBeenCalled();
      await writeFile(releaseFile, "");

      expect((await handled?.response)?.status).toBe(200);
      expect(startReviewSession).toHaveBeenCalledTimes(1);
      const submitted = await service.getComment(
        projectPath,
        include[0] as string,
      );
      expect(submitted).toMatchObject({
        status: "archived",
        targetSessionId: "new-sess",
      });
      expect(await service.listPending(projectPath)).toHaveLength(
        ANCHOR_COUNT - include.length,
      );
    });
  },
);
