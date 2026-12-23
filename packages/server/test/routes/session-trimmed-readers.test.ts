import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import * as pathTokens from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToolResultMediaStore } from "../../src/media/ToolResultMediaStore.js";
import { hashProjectPath } from "../../src/projects/gemini-project-map.js";
import { grokSessionMediaRoots } from "../../src/projects/paths.js";
import {
  createSessionsRoutes,
  type SessionsDeps,
} from "../../src/routes/sessions.js";
import { CopilotSessionReader } from "../../src/sessions/copilot-reader.js";
import { GeminiSessionReader } from "../../src/sessions/gemini-reader.js";
import { GrokSessionReader } from "../../src/sessions/grok-reader.js";
import { OpenCodeSessionReader } from "../../src/sessions/opencode-reader.js";
import type { ISessionReader } from "../../src/sessions/types.js";
import type { Message } from "../../src/supervisor/types.js";
import { pngData } from "../utils/trimmed-session-fixtures.js";

vi.mock("@yep-anywhere/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@yep-anywhere/shared")>();
  return {
    ...actual,
    findProjectPathTokens: vi.fn(actual.findProjectPathTokens),
  };
});

/**
 * Providers whose reader always returns the complete transcript. Each fixture
 * is the smallest native file with a prompt, a long tool body and a reply.
 */
type Provider = "copilot" | "gemini" | "grok" | "opencode";
type Row = Message & { _bodyTrimmed?: true; toolResultMedia?: unknown[] };

const BODY = "a line of tool output\n".repeat(200);
/** Rows a minute apart, so that the tool body is past the live edge. */
const at = (minute: number) =>
  new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

let root: string;
let projectPath: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-trimmed-readers-")));
  projectPath = join(root, "project");
  await mkdir(projectPath);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(path: string, content: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(
    path,
    typeof content === "string" || Buffer.isBuffer(content)
      ? content
      : JSON.stringify(content),
  );
}
const lines = (rows: object[]) =>
  `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

const readers: Record<
  Provider,
  () => Promise<{ sessionId: string; reader: ISessionReader }>
> = {
  async copilot() {
    const sessionId = "0a0a0a0a-0000-4000-8000-000000000199";
    const event = (id: string, type: string, data: object) => ({
      id,
      type,
      timestamp: at(Number(id)),
      data,
    });
    await write(
      join(root, "store", sessionId, "events.jsonl"),
      lines([
        event("0", "session.start", {
          sessionId,
          context: { cwd: projectPath },
        }),
        event("1", "user.message", { content: "Look at notes.ts" }),
        event("2", "tool.execution_complete", { result: BODY }),
        event("3", "assistant.message", { content: "**Read** `notes.ts`" }),
      ]),
    );
    return {
      sessionId,
      reader: new CopilotSessionReader(projectPath, join(root, "store")),
    };
  },

  async gemini() {
    const sessionId = "gemini-trimmed";
    const call = (id: string, status: string) => ({
      id,
      name: "run_shell_command",
      args: { command: `run ${id}` },
      status,
      timestamp: at(3),
      result: [
        {
          functionResponse: {
            id,
            name: "run_shell_command",
            response: { output: BODY },
          },
        },
      ],
    });
    await write(
      join(root, "store", "slug", "chats", `session-${sessionId}.json`),
      {
        sessionId,
        projectHash: hashProjectPath(projectPath),
        startTime: at(0),
        lastUpdated: at(9),
        messages: [
          { id: "ask", type: "user", timestamp: at(1), content: "Go" },
          {
            id: "mixed",
            type: "gemini",
            timestamp: at(2),
            content: "**Running** both",
            toolCalls: [call("good", "success"), call("bad", "error")],
          },
          {
            id: "reply",
            type: "gemini",
            timestamp: at(4),
            content: "**Done**",
          },
          { id: "thanks", type: "user", timestamp: at(9), content: "Thanks" },
        ],
      },
    );
    return {
      sessionId,
      reader: new GeminiSessionReader({
        sessionsDir: join(root, "store"),
        projectPath,
      }),
    };
  },

  async grok() {
    const sessionId = "grok-trimmed";
    const dir = join(root, "store", encodeURIComponent(projectPath), sessionId);
    const image = join(dir, "images", "1.png");
    const tool = (id: string, name: string, rawInput: object, out: object) => [
      {
        sessionUpdate: "tool_call",
        toolCallId: id,
        rawInput,
        _meta: {
          "x.ai/tool": {
            version: 1,
            name,
            kind: name,
            namespace: "xai",
            label: name,
            read_only: false,
            input: {},
          },
        },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "completed",
        rawOutput: out,
      },
    ];
    await write(join(dir, "summary.json"), {
      info: { id: sessionId, cwd: projectPath },
      created_at: at(0),
      updated_at: at(9),
      num_messages: 6,
      current_model_id: "grok-4.5",
    });
    await write(image, Buffer.from(pngData(0), "base64"));
    const chunk = (sessionUpdate: string, text: string) => ({
      sessionUpdate,
      content: { type: "text", text },
    });
    await write(
      join(dir, "updates.jsonl"),
      lines(
        [
          chunk("user_message_chunk", "Go"),
          ...tool(
            "edit",
            "search_replace",
            {
              variant: "SearchReplace",
              file_path: join(projectPath, "note.txt"),
              old_string: BODY,
              new_string: `${BODY}more`,
            },
            {
              type: "SearchReplace",
              EditsApplied: {
                absolute_path: join(projectPath, "note.txt"),
                old_string: BODY,
                new_string: `${BODY}more`,
              },
            },
          ),
          ...tool(
            "image",
            "image_gen",
            { variant: "ImageGen", prompt: "violet circuit" },
            { type: "ImageGen", path: image, filename: "1.png" },
          ),
          chunk("agent_message_chunk", "**Done**"),
        ].map((update, index) => ({
          timestamp: 1_796_083_200 + index * 60,
          params: { update },
        })),
      ),
    );
    return {
      sessionId,
      reader: new GrokSessionReader({
        sessionsDir: join(root, "store"),
        projectPath,
      }),
    };
  },

  async opencode() {
    const sessionId = "ses_trimmed";
    const storageDir = join(root, "store");
    await write(join(storageDir, "project", "prj.json"), {
      id: "prj",
      worktree: projectPath,
    });
    await write(join(storageDir, "session", "prj", `${sessionId}.json`), {
      id: sessionId,
      projectID: "prj",
      title: "Trimmed",
      time: { created: 1_000, updated: 9_000 },
    });
    const message = async (minute: number, role: string, parts: object[]) => {
      const id = `msg_${minute}`;
      await write(join(storageDir, "message", sessionId, `${id}.json`), {
        id,
        sessionID: sessionId,
        role,
        time: { created: minute * 60_000 },
      });
      for (const [index, part] of parts.entries())
        await write(join(storageDir, "part", id, `prt_${index}.json`), {
          id: `${id}-${index}`,
          ...part,
        });
    };
    await message(1, "user", [{ type: "text", text: "Go" }]);
    await message(2, "assistant", [
      { type: "text", text: "**Running** it" },
      {
        type: "tool",
        tool: "bash",
        callID: "call-1",
        state: {
          status: "completed",
          input: { command: "run it" },
          output: BODY,
        },
      },
    ]);
    await message(3, "assistant", [{ type: "text", text: "**Done**" }]);
    await message(9, "user", [{ type: "text", text: "Thanks" }]);
    return {
      sessionId,
      reader: new OpenCodeSessionReader({
        storageDir,
        databasePath: join(root, "none.db"),
        opencodePath: "/nonexistent/opencode",
        projectPath,
      }),
    };
  },
};

async function open(provider: Provider) {
  const { sessionId, reader } = await readers[provider]();
  const store = new ToolResultMediaStore({
    dataDir: join(root, "data"),
    resolveSourcePath: async () => null,
    providerSourceRoots: (context) =>
      context.provider === "grok"
        ? grokSessionMediaRoots(join(root, "store"), projectPath, sessionId)
        : [],
  });
  const routes = createSessionsRoutes({
    supervisor: {
      getProcessForSession: () => undefined,
      wasEverOwned: () => false,
    } as unknown as SessionsDeps["supervisor"],
    scanner: {
      getOrCreateProject: async (id: string) => ({
        id,
        path: projectPath,
        name: "project",
        sessionDir: join(root, "none"),
        provider,
      }),
    } as unknown as SessionsDeps["scanner"],
    readerFactory: () => reader,
    toolResultMediaStore: store,
  });
  const url = `/projects/${toUrlProjectId(projectPath)}/sessions/${sessionId}`;
  return {
    read: async (query = "") => {
      const response = await routes.request(url + query);
      expect(response.status).toBe(200);
      return (await response.json()) as { view?: string; messages: Row[] };
    },
    hydrate: async (messageIds: string[]) =>
      (await (
        await routes.request(`${url}/messages/hydrate`, {
          method: "POST",
          body: JSON.stringify({ messageIds }),
        })
      ).json()) as { messages: Row[]; missingIds: string[] },
  };
}

const idOf = (row: Row) => String(row.uuid ?? row.id);

it.each([
  ["gemini", 1],
  ["grok", 2],
  ["opencode", 1],
] as const)("trims and hydrates %s", async (provider, trimmedRows) => {
  const session = await open(provider);
  const full = await session.read();
  const trimmed = await session.read("?view=conversation");
  const lost = trimmed.messages.filter((row) => row._bodyTrimmed).map(idOf);
  expect(lost).toHaveLength(trimmedRows);
  expect(trimmed.messages.map(idOf)).toEqual(full.messages.map(idOf));
  expect(trimmed.messages.filter((row) => !row._bodyTrimmed)).toEqual(
    full.messages.filter((row) => !lost.includes(idOf(row))),
  );
  expect(await session.hydrate([...lost, "gone"])).toEqual({
    messages: full.messages.filter((row) => lost.includes(idOf(row))),
    missingIds: ["gone"],
  });
  expect(await session.read()).toEqual(full);
  // Grok names its generated image instead of embedding it; the call that made
  // it is not what the reader looks at, so its picture must stay.
  if (provider === "grok")
    expect(
      trimmed.messages.flatMap((row) => row.toolResultMedia ?? []),
    ).toMatchObject([{ state: "stored", mimeType: "image/png" }]);
});

it("does no filename work for a Copilot session, which has only text", async () => {
  const session = await open("copilot");
  const tokenized = vi.mocked(pathTokens.findProjectPathTokens);
  // Rendered replies are cached by content after the first read.
  await session.read();
  tokenized.mockClear();
  const full = await session.read();
  const forFull = tokenized.mock.calls.length;
  tokenized.mockClear();
  const trimmed = await session.read("?view=conversation");
  expect(tokenized).toHaveBeenCalledTimes(forFull);
  expect(full.messages).toHaveLength(2);
  expect(trimmed).toEqual({ ...full, view: "conversation" });
});
