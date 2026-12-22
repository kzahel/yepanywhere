import { transcriptMessages } from "./provider-session-fixtures.js";
import { parseNativeSessionId } from "@yep-anywhere/shared";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelInfoService } from "../../src/services/ModelInfoService.js";
import {
  createPiStreamState,
  mapPiEvent,
} from "../../src/sdk/providers/pi-event-mapping.js";
import { PiProvider } from "../../src/sdk/providers/pi.js";
import { augmentEditToolUses } from "../../src/sessions/persisted-augments.js";
import { sliceAtCompactBoundaries } from "../../src/sessions/pagination.js";
import { PiSessionReader } from "../../src/sessions/pi-reader.js";
import * as piTail from "../../src/sessions/pi-tail-window.js";
import type { Message } from "../../src/supervisor/types.js";

const projectId = "pi-project" as UrlProjectId;
const sessionId = "019pi-render-fixture";
const forkAnchors = [
  ["a2", false],
  ["ya-a2", false],
  ["pi-tool-result-call_2", true],
] as const;

function jsonLine(value: unknown): string {
  return JSON.stringify(value);
}

function textResult(text: string) {
  return [{ type: "text", text }];
}

function toolUseBlocks(messages: Message[]) {
  return messages.flatMap((message) => {
    const content = message.message?.content;
    if (!Array.isArray(content)) return [];
    return content.filter((block) => block.type === "tool_use");
  });
}

function toolResultMessages(messages: Message[]) {
  return messages.filter((message) => {
    const content = message.message?.content;
    return (
      Array.isArray(content) &&
      content.some((block) => block.type === "tool_result")
    );
  });
}

describe("PiSessionReader", () => {
  let testDir: string;
  let sessionsDir: string;
  let projectPath: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `pi-reader-test-${randomUUID()}`);
    sessionsDir = join(testDir, "sessions");
    projectPath = join(testDir, "project");
    await mkdir(projectPath, { recursive: true });
    await mkdir(join(sessionsDir, "--fixture--"), { recursive: true });
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  it("reloads a thinking-only truncation and image prompt with the active request's context usage", async () => {
    const model = "Qwen/Qwen4-35B-A3B-FP8";
    const provider = "ya-thor-04";
    const fullModel = `${provider}/${model}`;
    const timestamp = "2026-12-22T10:00:00.000Z";
    const assistant = {
      role: "assistant",
      provider,
      model,
      yaMessageId: "truncated",
      content: [{ type: "thinking", thinking: "Still reasoning" }],
      stopReason: "length",
      usage: {
        input: 1000,
        output: 1000,
        cacheRead: 2000,
        cacheWrite: 1000,
        totalTokens: 5000,
      },
    };
    const prompt = {
      role: "user",
      content: [
        { type: "text", text: "Inspect" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        { type: "text", text: "this" },
      ],
    };
    const record = (id: string, parentId: string | null, message: unknown) => ({
      type: "message",
      id,
      parentId,
      timestamp,
      message,
    });
    await writeFile(
      join(
        sessionsDir,
        "--fixture--",
        `${timestamp}_${sessionId}.jsonl`.replaceAll(":", "-"),
      ),
      [
        {
          type: "session",
          version: 3,
          id: sessionId,
          cwd: projectPath,
          timestamp,
        },
        record("u", null, prompt),
        record("a", "u", assistant),
        record("abandoned", "u", {
          ...assistant,
          usage: { totalTokens: 10000 },
        }),
        {
          type: "model_change",
          id: "switched",
          parentId: "a",
          timestamp,
          provider: "anthropic",
          modelId: "claude-opus-5",
        },
      ]
        .map(jsonLine)
        .join("\n"),
    );
    const models = new ModelInfoService();
    models.recordContextWindow(fullModel, 20_000, "pi");
    const reader = new PiSessionReader({
      sessionsDir,
      getContextWindow: (id) => models.getContextWindow(id, "pi"),
    });
    const loaded = await reader.getSession(sessionId, projectId);
    const [user, saved] = transcriptMessages(loaded, "pi");
    const [live] = mapPiEvent(
      { type: "message_end", message: assistant },
      sessionId,
      createPiStreamState("agent_settled"),
      () => Date.parse(timestamp),
    );
    expect(saved?.message).toEqual(live?.message);
    expect(saved?.uuid).toBe(live?.uuid);
    expect(saved?.message?.content).toEqual([
      { type: "thinking", thinking: "Still reasoning" },
      { type: "text", text: "Response truncated at the output token limit." },
    ]);
    expect(user?.message?.content).toEqual([
      prompt.content[0],
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
      },
      prompt.content[2],
    ]);
    expect(loaded?.summary.contextUsage).toEqual({
      inputTokens: 5000,
      contextWindow: 20_000,
      percentage: 25,
      outputTokens: 1000,
      cacheReadTokens: 2000,
      cacheCreationTokens: 1000,
    });
  });

  async function seedRetirementSessions() {
    for (const id of ["first", "second"])
      await writeFile(
        join(
          sessionsDir,
          "--fixture--",
          `2026-11-01T00-00-00-000Z_${id}.jsonl`,
        ),
        [
          {
            type: "session",
            version: 3,
            id,
            cwd: projectPath,
            timestamp: "2026-11-01T00:00:00Z",
          },
          {
            type: "message",
            id: "user",
            parentId: null,
            message: { role: "user", content: id },
          },
          {
            type: "message",
            id: "assistant",
            parentId: "user",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "answer" }],
            },
          },
        ]
          .map(jsonLine)
          .join("\n") + "\n",
      );
  }

  it("finds a session written after the directory scan other readers share", async () => {
    const otherPath = join(testDir, "other");
    const header = (id: string, cwd: string) =>
      `${jsonLine({ type: "session", id, cwd, timestamp: "2026-12-10T00:00:00.000Z" })}\n`;
    const dir = join(sessionsDir, "--fixture--");
    await writeFile(join(dir, "t_first.jsonl"), header("first", projectPath));

    const mine = new PiSessionReader({ sessionsDir, projectPath });
    const other = new PiSessionReader({ sessionsDir, projectPath: otherPath });
    expect(await other.listSessionFiles(sessionsDir)).toEqual([]);
    expect(
      (await mine.listSessionFiles(sessionsDir)).map((s) => s.sessionId),
    ).toEqual(["first"]);

    await writeFile(join(dir, "t_second.jsonl"), header("second", otherPath));
    expect(await other.getSessionFilePath("second")).toBe(
      join(dir, "t_second.jsonl"),
    );
    expect(await mine.getSessionFilePath("second")).toBeNull();
  });

  it("discards an accumulated list when retirement interrupts the second real parse", async () => {
    await seedRetirementSessions();
    const reader = new PiSessionReader({ sessionsDir, projectPath });
    const hooks = reader as unknown as {
      parseSession(info: unknown): Promise<unknown>;
    };
    const parse = hooks.parseSession.bind(reader);
    let release = () => {},
      entered = () => {},
      count = 0;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      entered = resolve;
    });
    hooks.parseSession = async (info) => {
      if (++count === 2) {
        entered();
        await gate;
      }
      return parse(info);
    };
    try {
      const pending = reader.listSessions(projectId);
      await paused;
      reader.close();
      release();
      expect(await pending).toEqual([]);
      expect(await reader.listSessions(projectId)).toEqual([]);
    } finally {
      release();
      reader.close();
    }
  });

  it.each([
    "history",
    "summary",
    "conditional",
    "excerpt",
    "file",
    "project",
  ] as const)(
    "refuses the pending %s result when a warmed acquisition resolves just before retirement",
    async (method) => {
      await seedRetirementSessions();
      const reader = new PiSessionReader({ sessionsDir, projectPath });
      let restoreExcerpt: (() => void) | undefined;
      try {
        expect(await reader.getSession("first", projectId)).not.toBeNull();
        const hooks = reader as unknown as {
          parseSession(info: unknown): Promise<unknown>;
          findSessionInfo(id: string): Promise<unknown>;
        };
        if (method === "excerpt") {
          const read = piTail.readPiAgentExcerpt;
          await reader.getLastAgentExcerpt("first");
          const excerpt = vi
            .spyOn(piTail, "readPiAgentExcerpt")
            .mockImplementation(async (path) => {
              const result = await read(path);
              reader.close();
              return result;
            });
          restoreExcerpt = () => excerpt.mockRestore();
        } else if (method === "file" || method === "project") {
          const find = hooks.findSessionInfo.bind(reader);
          hooks.findSessionInfo = (id) => {
            const result = find(id);
            void result.then(() => reader.close());
            return result;
          };
        } else {
          const parse = hooks.parseSession.bind(reader);
          hooks.parseSession = (info) => {
            const result = parse(info);
            void result.then(() => reader.close());
            return result;
          };
        }
        const result = await (method === "history"
          ? reader.getSession("first", projectId)
          : method === "summary"
            ? reader.getSessionSummary("first", projectId)
            : method === "conditional"
              ? reader.getSessionSummaryIfChanged("first", projectId, 0, 0)
              : method === "excerpt"
                ? reader.getLastAgentExcerpt("first")
                : method === "file"
                  ? reader.getSessionFilePath("first")
                  : reader.getSessionProjectPath("first"));
        expect(result).toBe(method === "excerpt" ? undefined : null);
      } finally {
        restoreExcerpt?.();
        reader.close();
      }
    },
  );

  it("reloads pi JSONL actions in the same canonical shape as the live view", async () => {
    const jsonl = [
      jsonLine({
        type: "session",
        version: 3,
        id: sessionId,
        cwd: projectPath,
        timestamp: "2026-06-22T00:00:00.000Z",
      }),
      jsonLine({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-06-22T00:00:01.000Z",
        message: { role: "user", content: "inspect files" },
      }),
      jsonLine({
        type: "message",
        id: "a-read",
        parentId: "u1",
        timestamp: "2026-06-22T00:00:02.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "read-1",
              name: "read",
              arguments: { path: "src/a.ts", offset: 2, limit: 2 },
            },
          ],
          provider: "anthropic",
          model: "claude-sonnet-4-5",
        },
      }),
      jsonLine({
        type: "message",
        id: "r-read",
        parentId: "a-read",
        timestamp: "2026-06-22T00:00:03.000Z",
        message: {
          role: "toolResult",
          toolCallId: "read-1",
          toolName: "read",
          content: textResult("line2\nline3"),
          isError: false,
        },
      }),
      jsonLine({
        type: "message",
        id: "a-bash",
        parentId: "r-read",
        timestamp: "2026-06-22T00:00:04.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "bash-1",
              name: "bash",
              arguments: { command: "printf 'ok\\n'", timeout: 10 },
            },
          ],
        },
      }),
      jsonLine({
        type: "message",
        id: "r-bash",
        parentId: "a-bash",
        timestamp: "2026-06-22T00:00:05.000Z",
        message: {
          role: "toolResult",
          toolCallId: "bash-1",
          toolName: "bash",
          content: textResult("ok\n"),
          isError: false,
        },
      }),
      jsonLine({
        type: "message",
        id: "a-apply-patch",
        parentId: "r-bash",
        timestamp: "2026-06-22T00:00:06.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "apply-1",
              name: "apply_patch",
              arguments: {
                patch:
                  "*** Begin Patch\n*** Update File: src/b.ts\n@@\n-old\n+new\n*** End Patch",
              },
            },
          ],
        },
      }),
      jsonLine({
        type: "message",
        id: "r-apply-patch",
        parentId: "a-apply-patch",
        timestamp: "2026-06-22T00:00:07.000Z",
        message: {
          role: "toolResult",
          toolCallId: "apply-1",
          toolName: "apply_patch",
          content: textResult("Patch applied successfully."),
          isError: false,
        },
      }),
      jsonLine({
        type: "message",
        id: "a-edit",
        parentId: "r-apply-patch",
        timestamp: "2026-06-22T00:00:08.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "edit-1",
              name: "edit",
              arguments: {
                path: "src/a.ts",
                edits: [
                  { oldText: "one", newText: "two" },
                  { oldText: "red", newText: "blue" },
                ],
              },
            },
          ],
        },
      }),
      jsonLine({
        type: "message",
        id: "r-edit",
        parentId: "a-edit",
        timestamp: "2026-06-22T00:00:09.000Z",
        message: {
          role: "toolResult",
          toolCallId: "edit-1",
          toolName: "edit",
          content: textResult("Successfully replaced 2 block(s) in src/a.ts."),
          details: {
            patch:
              "--- src/a.ts\n+++ src/a.ts\n@@ -1,2 +1,2 @@\n-one\n-red\n+two\n+blue",
          },
          isError: false,
        },
      }),
      jsonLine({
        type: "message",
        id: "a-edit-error",
        parentId: "r-edit",
        timestamp: "2026-06-22T00:00:10.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "edit-err",
              name: "edit",
              arguments: {
                path: "src/a.ts",
                edits: [{ oldText: "missing", newText: "replacement" }],
              },
            },
          ],
        },
      }),
      jsonLine({
        type: "message",
        id: "r-edit-error",
        parentId: "a-edit-error",
        timestamp: "2026-06-22T00:00:11.000Z",
        message: {
          role: "toolResult",
          toolCallId: "edit-err",
          toolName: "edit",
          content: textResult("Could not find edits[0] in src/a.ts."),
          details: {},
          isError: true,
        },
      }),
    ].join("\n");

    await writeFile(
      join(
        sessionsDir,
        "--fixture--",
        `2026-06-22T00-00-00-000Z_${sessionId}.jsonl`,
      ),
      `${jsonl}\n`,
    );

    const reader = new PiSessionReader({ sessionsDir, projectPath });
    const loaded = await reader.getSession(sessionId, projectId);
    expect(loaded?.summary).toMatchObject({
      id: sessionId,
      provider: "pi",
      messageCount: 11,
      title: "inspect files",
    });

    const messages = transcriptMessages(loaded, "pi");
    await augmentEditToolUses(messages);

    const uses = toolUseBlocks(messages);
    expect(
      uses.map((block) => ({ name: block.name, input: block.input })),
    ).toEqual([
      {
        name: "Read",
        input: { file_path: "src/a.ts", offset: 2, limit: 2 },
      },
      { name: "Bash", input: { command: "printf 'ok\\n'", timeout: 10 } },
      {
        name: "Edit",
        input: expect.objectContaining({
          patch:
            "*** Begin Patch\n*** Update File: src/b.ts\n@@\n-old\n+new\n*** End Patch",
          rawPatch:
            "*** Begin Patch\n*** Update File: src/b.ts\n@@\n-old\n+new\n*** End Patch",
          _rawPatch:
            "*** Begin Patch\n*** Update File: src/b.ts\n@@\n-old\n+new\n*** End Patch",
          _structuredPatch: expect.any(Array),
        }),
      },
      {
        name: "Edit",
        input: expect.objectContaining({
          file_path: "src/a.ts",
          edits: [
            { oldText: "one", newText: "two" },
            { oldText: "red", newText: "blue" },
          ],
          _rawPatch:
            "--- src/a.ts\n+++ src/a.ts\n@@ -1,2 +1,2 @@\n-one\n-red\n+two\n+blue",
          _structuredPatch: expect.any(Array),
        }),
      },
      {
        name: "Edit",
        input: expect.objectContaining({
          file_path: "src/a.ts",
          old_string: "missing",
          new_string: "replacement",
        }),
      },
    ]);

    const results = toolResultMessages(messages);
    expect(results.map((message) => message.toolUseResult)).toEqual([
      {
        type: "text",
        file: {
          filePath: "src/a.ts",
          content: "line2\nline3",
          numLines: 2,
          startLine: 2,
          totalLines: 3,
        },
      },
      { stdout: "ok\n", stderr: "", interrupted: false, isImage: false },
      expect.objectContaining({
        filePath: "",
        structuredPatch: [],
        piText: "Patch applied successfully.",
      }),
      expect.objectContaining({
        filePath: "src/a.ts",
        structuredPatch: [],
        piText: "Successfully replaced 2 block(s) in src/a.ts.",
      }),
      "Could not find edits[0] in src/a.ts.",
    ]);
  });

  it("uses Pi's persistence timestamps and shows an active assistant failure", async () => {
    const id = "pi-timestamps";
    const promptTime = "2026-12-18T00:00:01.000Z";
    const failureTime = "2026-12-18T00:00:09.000Z";
    const fallbackTime = "2026-12-18T00:00:12.000Z";

    await writeFile(
      join(sessionsDir, "--fixture--", `2026-12-18T00-00-00-000Z_${id}.jsonl`),
      [
        {
          type: "session",
          version: 3,
          id,
          cwd: projectPath,
          timestamp: "2026-12-18T00:00:00.000Z",
        },
        {
          type: "message",
          id: "prompt",
          parentId: null,
          timestamp: promptTime,
          message: {
            role: "user",
            content: textResult("Check this"),
            timestamp: Date.parse(promptTime) - 100,
          },
        },
        {
          type: "message",
          id: "failed",
          parentId: "prompt",
          timestamp: failureTime,
          message: {
            role: "assistant",
            content: [{ type: "thinking", thinking: "Checking..." }],
            stopReason: "error",
            errorMessage: "Service unavailable",
            timestamp: Date.parse(promptTime) + 100,
          },
        },
        {
          type: "future_entry",
          id: "future",
          parentId: "failed",
          timestamp: failureTime,
        },
        {
          type: "message",
          id: "partial",
          parentId: "future",
          timestamp: "invalid",
          message: {
            role: "assistant",
            content: textResult("Partial answer"),
            stopReason: "error",
            errorMessage: "Connection lost",
            timestamp: Date.parse(fallbackTime),
          },
        },
      ]
        .map(jsonLine)
        .join("\n"),
    );

    const reader = new PiSessionReader({ sessionsDir, projectPath });
    const loaded = await reader.getSession(id, projectId);
    const messages =
      loaded?.data.provider === "pi" ? loaded.data.session.messages : [];
    expect(messages.map((message) => message.timestamp)).toEqual([
      promptTime,
      failureTime,
      fallbackTime,
    ]);
    expect(messages.map((message) => message.message?.content)).toEqual([
      "Check this",
      [
        { type: "thinking", thinking: "Checking..." },
        { type: "text", text: "Service unavailable" },
      ],
      textResult("Partial answer"),
    ]);
  });

  it("shows a turn refused over its thinking level once, with its refusal after the prompt", async () => {
    const retrySessionId = "019pi-effort-retry";
    const refusal =
      "400 Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low.";
    const jsonl = [
      jsonLine({
        type: "session",
        version: 3,
        id: retrySessionId,
        cwd: projectPath,
        timestamp: "2026-09-27T00:00:00.000Z",
      }),
      // The refused turn, left on an abandoned branch by the set-aside.
      jsonLine({
        type: "message",
        id: "u-refused",
        parentId: null,
        timestamp: "2026-09-27T00:00:01.000Z",
        message: { role: "user", content: "ping" },
      }),
      jsonLine({
        type: "message",
        id: "a-refused",
        parentId: "u-refused",
        timestamp: "2026-09-27T00:00:02.000Z",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: refusal,
        },
      }),
      // What the set-aside and the resend append to the active branch.
      jsonLine({
        type: "custom",
        id: "c-retry",
        parentId: null,
        timestamp: "2026-09-27T00:00:03.000Z",
        customType: "yep-anywhere.effort-retry",
        data: { refusedLevel: "high", retryLevel: "medium", error: refusal },
      }),
      jsonLine({
        type: "thinking_level_change",
        id: "t-medium",
        parentId: "c-retry",
        timestamp: "2026-09-27T00:00:04.000Z",
        thinkingLevel: "medium",
      }),
      jsonLine({
        type: "message",
        id: "u-resent",
        parentId: "t-medium",
        timestamp: "2026-09-27T00:00:05.000Z",
        message: { role: "user", content: "ping" },
      }),
      jsonLine({
        type: "message",
        id: "a-answer",
        parentId: "u-resent",
        timestamp: "2026-09-27T00:00:06.000Z",
        message: { role: "assistant", content: textResult("pong") },
      }),
    ].join("\n");
    await writeFile(
      join(
        sessionsDir,
        "--fixture--",
        `2026-09-27T00-00-00-000Z_${retrySessionId}.jsonl`,
      ),
      `${jsonl}\n`,
    );

    const reader = new PiSessionReader({ sessionsDir, projectPath });
    const loaded = await reader.getSession(retrySessionId, projectId);
    const messages =
      loaded?.data.provider === "pi" ? loaded.data.session.messages : [];
    expect(
      messages.map((message) => [message.uuid, message.message?.content]),
    ).toEqual([
      ["u-resent", "ping"],
      [
        "c-retry",
        `_This model refused thinking level **high**, so the turn was retried at **medium**._\n\n> ${refusal}`,
      ],
      ["a-answer", [{ type: "text", text: "pong" }]],
    ]);
  });

  it("uses visible assistant text, not hidden thinking, for lastAgentText", async () => {
    const visibleSessionId = "019pi-visible-last-agent";
    const jsonl = [
      jsonLine({
        type: "session",
        version: 3,
        id: visibleSessionId,
        cwd: projectPath,
        timestamp: "2026-06-22T00:00:00.000Z",
      }),
      jsonLine({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-06-22T00:00:01.000Z",
        message: { role: "user", content: "inspect files" },
      }),
      jsonLine({
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-06-22T00:00:02.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "visible result" }],
        },
      }),
      jsonLine({
        type: "message",
        id: "a2",
        parentId: "a1",
        timestamp: "2026-06-22T00:00:03.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "hidden reasoning that should not drive previews",
            },
          ],
        },
      }),
    ].join("\n");
    await writeFile(
      join(
        sessionsDir,
        "--fixture--",
        `2026-06-22T00-00-00-000Z_${visibleSessionId}.jsonl`,
      ),
      `${jsonl}\n`,
    );

    const reader = new PiSessionReader({ sessionsDir, projectPath });
    const summary = await reader.getSessionSummary(visibleSessionId, projectId);
    expect(summary?.lastAgentText).toBe("visible result");
    expect(await reader.getLastAgentExcerpt(visibleSessionId)).toBe(
      "visible result",
    );
  });

  it.each([false, true])(
    "projects only post-compaction context usage (post-compaction reply: %s)",
    async (hasReply) => {
      const timestamp = "2026-12-22T10:00:00.000Z";
      const assistant = (
        id: string,
        parentId: string | null,
        input: number,
      ) => ({
        type: "message",
        id,
        parentId,
        timestamp,
        message: {
          role: "assistant",
          content: [{ type: "text", text: id }],
          usage: { input, output: 20, totalTokens: input + 20 },
        },
      });
      await writeFile(
        join(sessionsDir, "--fixture--", `fixture_${sessionId}.jsonl`),
        [
          {
            type: "session",
            version: 3,
            id: sessionId,
            cwd: projectPath,
            timestamp,
          },
          assistant("before", null, 19_000),
          {
            type: "compaction",
            id: "compact",
            parentId: "before",
            timestamp,
            summary: "Retained context",
            firstKeptEntryId: "before",
            tokensBefore: 19_020,
          },
          {
            type: "message",
            id: "next",
            parentId: "compact",
            timestamp,
            message: { role: "user", content: "Continue" },
          },
          ...(hasReply ? [assistant("reply", "next", 3_980)] : []),
        ]
          .map(jsonLine)
          .join("\n") + "\n",
      );
      const reader = new PiSessionReader({
        sessionsDir,
        getContextWindow: () => 20_000,
      });
      const summary = await reader.getSessionSummary(sessionId, projectId);
      expect(summary).not.toBeNull();
      expect(summary?.contextUsage).toEqual(
        hasReply
          ? {
              inputTokens: 4_000,
              outputTokens: 20,
              percentage: 20,
              contextWindow: 20_000,
            }
          : undefined,
      );
    },
  );

  it("renders and counts compactions on the active path only", async () => {
    const timestamp = "2026-12-18T13:00:01.000Z";
    const rows = [
      {
        type: "session",
        id: sessionId,
        cwd: projectPath,
        timestamp,
        version: 3,
      },
      {
        type: "message",
        id: "u1",
        parentId: null,
        message: { role: "user", content: "Before compaction" },
      },
      ...["abandoned", "kept"].map((id) => ({
        type: "compaction",
        id,
        parentId: "u1",
        timestamp,
        summary: `Summary for ${id}`,
        firstKeptEntryId: "u1",
        tokensBefore: 12500,
      })),
      {
        type: "message",
        id: "a1",
        parentId: "kept",
        message: {
          role: "assistant",
          yaMessageId: "",
          content: [{ type: "text", text: "After compaction" }],
        },
      },
    ];
    await writeFile(
      join(sessionsDir, "--fixture--", `fixture_${sessionId}.jsonl`),
      rows.map(jsonLine).join("\n") + "\n",
    );
    const reader = new PiSessionReader({ sessionsDir, projectPath });
    const loaded = await reader.getSession(sessionId, projectId);
    const messages = transcriptMessages(loaded, "pi");
    expect(messages.map((message) => message.uuid)).toEqual([
      "u1",
      "kept",
      "a1",
    ]);
    const tail = sliceAtCompactBoundaries(messages, 1);
    expect(tail.pagination.totalCompactions).toBe(1);
    expect(tail.messages[0]).toMatchObject({
      type: "system",
      subtype: "compact_boundary",
      uuid: "kept",
      timestamp,
      content: "Context compacted",
      compactSummaryText: "Summary for kept",
      compactMetadata: { preTokens: 12500 },
    });
  });

  it.each(forkAnchors)("forks a pi session at %s", async (anchor, hasTool) => {
    const sourceSessionId = "019pi-source-session";
    const sourcePath = join(
      sessionsDir,
      "--fixture--",
      `2026-06-22T00-00-00-000Z_${sourceSessionId}.jsonl`,
    );
    const jsonl = [
      jsonLine({
        type: "session",
        version: 3,
        id: sourceSessionId,
        cwd: projectPath,
        timestamp: "2026-06-22T00:00:00.000Z",
      }),
      jsonLine({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-06-22T00:00:01.000Z",
        message: { role: "user", content: "first" },
      }),
      jsonLine({
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-06-22T00:00:02.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "one" }],
        },
      }),
      jsonLine({
        type: "message",
        id: "u2",
        parentId: "a1",
        timestamp: "2026-06-22T00:00:03.000Z",
        message: { role: "user", content: "second" },
      }),
      jsonLine({
        type: "message",
        id: "a2",
        parentId: "u2",
        timestamp: "2026-06-22T00:00:04.000Z",
        message: {
          role: "assistant",
          yaMessageId: "ya-a2",
          content: [
            {
              type: "toolCall",
              id: "call_2",
              name: "bash",
              arguments: { command: "pwd" },
            },
          ],
        },
      }),
      jsonLine({
        type: "message",
        id: "r2",
        parentId: "a2",
        timestamp: "2026-06-22T00:00:04.500Z",
        message: {
          role: "toolResult",
          toolCallId: "call_2",
          toolName: "bash",
          content: textResult("/example"),
          isError: false,
        },
      }),
      jsonLine({
        type: "message",
        id: "u3",
        parentId: "r2",
        timestamp: "2026-06-22T00:00:05.000Z",
        message: { role: "user", content: "third" },
      }),
      jsonLine({
        type: "message",
        id: "a3",
        parentId: "u3",
        timestamp: "2026-06-22T00:00:06.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "three" }],
        },
      }),
    ].join("\n");
    await writeFile(sourcePath, `${jsonl}\n`);

    const provider = new PiProvider({ sessionsDir });
    const fork = await provider.forkSession({
      nativeSessionId: parseNativeSessionId(sourceSessionId),
      cwd: projectPath,
      upToMessageId: anchor,
      title: "Forked pi session",
    });

    expect(fork.nativeSessionId).not.toBe(sourceSessionId);
    const files = await readdir(join(sessionsDir, "--fixture--"));
    const forkFile = files.find((file) =>
      file.endsWith(`_${fork.nativeSessionId}.jsonl`),
    );
    expect(forkFile).toBeTruthy();

    const forkRaw = await readFile(
      join(sessionsDir, "--fixture--", forkFile ?? ""),
      "utf-8",
    );
    const forkEntries = forkRaw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(forkEntries[0]).toMatchObject({
      type: "session",
      id: fork.nativeSessionId,
      cwd: projectPath,
      parentSession: sourcePath,
    });
    expect(
      forkEntries.slice(1).map((entry) => ({
        type: entry.type,
        id: entry.id,
        parentId: entry.parentId,
      })),
    ).toEqual([
      { type: "message", id: "u1", parentId: null },
      { type: "message", id: "a1", parentId: "u1" },
      { type: "message", id: "u2", parentId: "a1" },
      { type: "message", id: "a2", parentId: "u2" },
      ...(hasTool ? [{ type: "message", id: "r2", parentId: "a2" }] : []),
    ]);

    const reader = new PiSessionReader({ sessionsDir, projectPath });
    const loaded = await reader.getSession(fork.nativeSessionId, projectId);
    expect(loaded?.summary).toMatchObject({
      id: fork.nativeSessionId,
      provider: "pi",
      messageCount: hasTool ? 5 : 4,
      title: "first",
    });
    expect(
      transcriptMessages(loaded, "pi").map((message) => message.uuid),
    ).toEqual([
      "u1",
      "a1",
      "u2",
      "ya-a2",
      ...(hasTool ? ["pi-tool-result-call_2"] : []),
    ]);
  });
});
