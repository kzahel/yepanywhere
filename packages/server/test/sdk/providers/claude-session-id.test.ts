import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  nativeSessionRef,
  parseNativeSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeCwdProjectDirectory } from "../../../src/projects/claude-project-directory.js";
import { ClaudeProvider } from "../../../src/sdk/providers/claude.js";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => ({
  ...(await original<object>()),
  query,
}));

describe("Claude session ids", () => {
  afterEach(() => {
    query.mockReset();
    vi.unstubAllEnvs();
  });

  async function launchOptions(
    options: Pick<
      Parameters<ClaudeProvider["startSession"]>[0],
      "newSessionId" | "resumeSessionId" | "nativeResumeSource"
    > & { cwd?: string },
  ): Promise<Record<string, unknown>> {
    let launched: Record<string, unknown> = {};
    query.mockImplementation(({ options: queryOptions }) =>
      (async function* () {
        launched = queryOptions;
        yield { type: "result", session_id: "sess", subtype: "success" };
      })(),
    );
    const session = await new ClaudeProvider().startSession({
      cwd: process.cwd(),
      ...options,
    });
    try {
      for await (const _message of session.iterator) {
        // drain the single result
      }
    } finally {
      await session.abort();
    }
    return launched;
  }

  it("starts a new session under the caller's id", async () => {
    const options = await launchOptions({ newSessionId: "ya-minted-id" });
    expect(options).toMatchObject({ sessionId: "ya-minted-id" });
    expect(options.resume).toBeUndefined();
  });

  it("launches in the physical cwd used for first-transcript binding and scoped resume", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "ya-claude-launch-"));
    try {
      const physicalCwd = await realpath(
        (await mkdir(join(scratch, "Project"), { recursive: true })) as string,
      );
      const caseAlias = join(scratch, "project");
      const cwd =
        (await realpath(caseAlias).catch(() => undefined)) === physicalCwd
          ? caseAlias
          : physicalCwd + sep;
      expect(cwd).not.toBe(physicalCwd);
      // A relative config home must resolve from the same cwd as the child.
      vi.stubEnv("CLAUDE_CONFIG_DIR", ".claude-test");
      const provider = new ClaudeProvider();
      const namespace = await provider.getNewSessionNamespace(cwd);
      const newSessionId = "019a0000-bbbb-7bbb-8bbb-bbbbbbbbbbbb";
      const launch = await launchOptions({ cwd, newSessionId });
      expect(launch.cwd).toBe(physicalCwd);
      expect(namespace.storageScope).toBe(
        join(
          physicalCwd,
          ".claude-test",
          "projects",
          claudeCwdProjectDirectory(launch.cwd as string),
        ),
      );
      await mkdir(namespace.storageScope, { recursive: true });
      const native = nativeSessionRef(
        "claude",
        namespace.storageScope,
        parseNativeSessionId(newSessionId),
      );
      const resumed = await launchOptions({
        cwd,
        resumeSessionId: newSessionId,
        nativeResumeSource: {
          native,
          projectId: toUrlProjectId(cwd),
          filePath: join(namespace.storageScope, `${newSessionId}.jsonl`),
        },
      });
      expect(resumed.cwd).toBe(physicalCwd);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("never combines a caller id with resume", async () => {
    const options = await launchOptions({
      newSessionId: "ya-minted-id",
      resumeSessionId: "existing-id",
    });
    expect(options).toMatchObject({ resume: "existing-id" });
    expect(options.sessionId).toBeUndefined();
  });
});
