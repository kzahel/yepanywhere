import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  nativeSessionRef,
  parseNativeSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { expect, it, vi } from "vitest";
import { ClaudeProvider } from "../../../src/sdk/providers/claude.js";
import { resolveClaudeSdkNativeExecutable } from "../../../src/sdk/providers/claude-executable.js";

const pinnedExecutable = resolveClaudeSdkNativeExecutable();
const nativeTest = pinnedExecutable ? it : it.skip;

/** Claude's conventional folder for a working directory. */
const folderOf = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");

function transcript(cwd: string, nativeId: string, text: string) {
  return `${[
    {
      type: "user",
      uuid: "11111111-1111-4111-8111-111111111111",
      parentUuid: null,
      isSidechain: false,
      sessionId: nativeId,
      cwd,
      timestamp: "2026-11-01T00:00:00Z",
      message: { role: "user", content: text },
    },
    {
      type: "assistant",
      uuid: "22222222-2222-4222-8222-222222222222",
      parentUuid: "11111111-1111-4111-8111-111111111111",
      isSidechain: false,
      sessionId: nativeId,
      cwd,
      timestamp: "2026-11-01T00:00:01Z",
      message: {
        id: "msg_worktree_seed",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "Seed answer" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 3 },
      },
    },
    { type: "relocated", relocatedCwd: cwd, sessionId: nativeId },
  ]
    .map((record) => JSON.stringify(record))
    .join("\n")}\n`;
}

// Claude moves a session's transcript into a worktree's folder when the
// session enters it. YA launches from the saved project without
// CLAUDE_CONFIG_DIR, the default install, so it has no folder selector and
// relies on Claude's id search (topics/session-identity.md).
nativeTest(
  "resumes a Claude transcript Claude moved into a worktree's folder, and refuses a stale copy",
  { timeout: 15000 },
  async () => {
    for (const key of Object.keys(process.env))
      if (/^(ANTHROPIC_|CLAUDE_|AGENT_|YEP_PROVIDER_HOST_)/.test(key))
        vi.stubEnv(key, undefined);
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "ya-claude-worktree-resume-")),
    );
    const home = join(root, "home");
    const repo = join(root, "repo");
    const worktree = join(repo, ".claude", "worktrees", "wt");
    const projects = join(home, ".claude", "projects");
    const nativeId = parseNativeSessionId(
      "019a0000-bbbb-7bbb-8bbb-bbbbbbbbbbbb",
    );
    await mkdir(repo, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    );
    git("worktree", "add", "-q", worktree);
    const moved = join(projects, folderOf(worktree));
    await mkdir(moved, { recursive: true });
    await writeFile(
      join(moved, `${nativeId}.jsonl`),
      transcript(worktree, nativeId, "MOVED_WORKTREE_HISTORY"),
    );

    const bodies: string[] = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      if (req.url?.includes("/messages/count_tokens")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ input_tokens: 100 }));
        return;
      }
      if (!req.url?.includes("/messages")) {
        res.setHeader("content-type", "application/json");
        res.end("{}");
        return;
      }
      bodies.push(raw);
      res.setHeader("content-type", "text/event-stream");
      const event = (type: string, data: Record<string, unknown>) =>
        res.write(
          `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
        );
      event("message_start", {
        message: {
          id: "msg_worktree_response",
          type: "message",
          role: "assistant",
          content: [],
          model: "claude-sonnet-4-6",
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 0 },
        },
      });
      event("content_block_start", {
        index: 0,
        content_block: { type: "text", text: "" },
      });
      event("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "Worktree title" },
      });
      event("content_block_stop", { index: 0 });
      event("message_delta", {
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 3 },
      });
      event("message_stop", {});
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw Error("missing local listener");
    for (const [key, value] of Object.entries({
      HOME: home,
      USERPROFILE: home,
      ANTHROPIC_API_KEY: "owned-fixture-key",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      CLAUDE_CODE_EXECUTABLE: pinnedExecutable!,
    }))
      vi.stubEnv(key, value);
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 12000);
    const retitle = () =>
      new ClaudeProvider().generateSummary({
        purpose: "session-retitle",
        strategy: "fork",
        generatorSessionId: nativeId,
        nativeSource: {
          native: nativeSessionRef("claude", moved, nativeId),
          filePath: join(moved, `${nativeId}.jsonl`),
          projectId: toUrlProjectId(repo),
        },
        cwd: repo,
        model: "sonnet",
        signal: controller.signal,
      });
    try {
      // The launch directory's folder has no copy: Claude finds the moved one.
      expect((await retitle()).text).toBe("Worktree title");
      expect(bodies.join("\n")).toContain("MOVED_WORKTREE_HISTORY");

      // A stale copy in the launch directory's folder would win Claude's
      // search, so the launch refuses before any model request, including
      // when that folder is a link Claude would follow.
      const stale = join(projects, folderOf(repo));
      const linked = join(root, "linked-folder");
      await mkdir(linked);
      await writeFile(
        join(linked, `${nativeId}.jsonl`),
        transcript(repo, nativeId, "LINKED_STALE_HISTORY"),
      );
      await symlink(linked, stale, "junction");
      const beforeLinked = bodies.length;
      await expect(retitle()).rejects.toThrow("another copy");
      expect(bodies).toHaveLength(beforeLinked);
      await rm(stale);
      await mkdir(stale, { recursive: true });
      await writeFile(
        join(stale, `${nativeId}.jsonl`),
        transcript(repo, nativeId, "STALE_MAIN_HISTORY"),
      );
      const requests = bodies.length;
      await expect(retitle()).rejects.toThrow("another copy");
      expect(bodies).toHaveLength(requests);
    } finally {
      clearTimeout(deadline);
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  },
);
