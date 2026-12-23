// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type CodexSessionEntry,
  getCodexToolCorrelation,
  type OpenCodeSessionEntry,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { trimConversationBodies } from "@yep-anywhere/shared/transcript/conversationBodyTrim";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import { codexSessionFixture } from "../../server/test/sessions/provider-session-fixtures";
import {
  antigravityLogLines,
  projectAntigravityLog,
} from "../../server/src/sessions/antigravity-log-projection";
import { normalizeSession } from "../../server/src/sessions/normalization";
import {
  codexCallIdentity,
  isSameCodexCall,
} from "@yep-anywhere/shared/transcript/codexCallIdentity";
import { reconcileCodexToolMessages } from "../src/lib/codexToolReconciliation";
import { buildSessionDetailRenderItems } from "../src/lib/sessionDetail/renderItems";
import type { Message } from "../src/types";
import { sessionToolUrls } from "../src/lib/sessionVhostApps";
import {
  convertNotificationToSDKMessages,
  createLiveEventState,
} from "../../server/src/sdk/providers/codex-live-event-conversion";
import { augmentPersistedSessionMessages } from "../../server/src/sessions/persisted-augments";
import { ClaudeSessionReader } from "../../server/src/sessions/reader";
import type { LoadedSession } from "../../server/src/sessions/types";
import type { Message as ServerMessage } from "../../server/src/supervisor/types";
import {
  body,
  bodyTags,
  expectSameConversationView,
  shownAppLinks,
  toolCall,
} from "./utils/conversationBodyTrimParity";

const SESSION = "882a9607-29ac-4798-9a7f-2a78d5f6a2bf";
const START = Date.parse("2026-12-23T10:00:00Z");
const at = (index: number) => new Date(START + index * 1000).toISOString();

type Block = Record<string, unknown>;

const use = (id: string, name: string, input: unknown): Block => ({
  type: "tool_use",
  id,
  name,
  input,
});
const result = (id: string, content: unknown, isError = false): Block => ({
  type: "tool_result",
  tool_use_id: id,
  content,
  ...(isError ? { is_error: true } : {}),
});
const text = (value: string): Block => ({ type: "text", text: value });
const thinking = (tag: string): Block => ({
  type: "thinking",
  thinking: body(tag, 8),
  signature: `<<signature-${tag}>>${"s".repeat(400)}`,
});

interface Row {
  role: "user" | "assistant";
  content: string | Block[];
  extra?: Record<string, unknown>;
}
const user = (content: Row["content"], extra?: Row["extra"]): Row => ({
  role: "user",
  content,
  extra,
});
const assistant = (...content: Block[]): Row => ({
  role: "assistant",
  content,
});
/** One completed Claude call: its use row, then its result row. */
const call = (
  id: string,
  name: string,
  input: unknown,
  content: unknown,
  toolUseResult?: unknown,
): Row[] => [
  assistant(use(id, name, input)),
  user(
    [result(id, content)],
    toolUseResult === undefined ? {} : { toolUseResult },
  ),
];

/** Rows as Claude's own JSONL, read by the production reader. */
async function readClaude(rows: readonly Row[]): Promise<ServerMessage[]> {
  const uuid = (index: number) =>
    `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const directory = await mkdtemp(join(tmpdir(), "ya-body-trim-"));
  const reader = new ClaudeSessionReader({ sessionDir: directory });
  try {
    const lines = rows.map((row, index) =>
      JSON.stringify({
        type: row.role,
        uuid: uuid(index),
        parentUuid: index === 0 ? null : uuid(index - 1),
        sessionId: SESSION,
        timestamp: at(index),
        cwd: "/repo",
        message: {
          id: `message-${index}`,
          role: row.role,
          content: row.content,
          ...(row.role === "assistant"
            ? { type: "message", model: "claude-opus-5-6" }
            : {}),
        },
        ...row.extra,
      }),
    );
    await writeFile(
      join(directory, `${SESSION}.jsonl`),
      `${lines.join("\n")}\n`,
    );
    const loaded = await reader.getSession(SESSION, toUrlProjectId(directory));
    if (!loaded) throw new Error("Claude rows did not load");
    return normalizeSession(loaded).messages;
  } finally {
    await reader.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function readCodex(payloads: readonly Record<string, unknown>[]) {
  const entries = payloads.map((payload, index) => ({
    type:
      payload.type === "user_message" || payload.type === "exec_command_end"
        ? "event_msg"
        : "response_item",
    timestamp: at(index),
    payload,
  })) as CodexSessionEntry[];
  return normalizeSession(
    codexSessionFixture(entries, {
      id: "codex-trim",
      title: "Trim",
      provider: "codex",
      from: at(0),
      to: at(entries.length),
    }),
  ).messages;
}

const shellResult = (stdout: string, extra = {}) => ({
  stdout,
  stderr: "",
  interrupted: false,
  isImage: false,
  ...extra,
});

describe("conversation body trimming", () => {
  it("keeps a Claude turn's supervision facts while removing its bodies", async () => {
    const window = await readClaude([
      user("Refactor the parser <<prompt>>"),
      assistant(
        thinking("thought-1"),
        text(body("prose")),
        use("write", "Write", {
          file_path: "/repo/src/parser.ts",
          content: body("write-input"),
        }),
      ),
      user([result("write", body("write-text"))], {
        toolUseResult: {
          type: "create",
          filePath: "/repo/src/parser.ts",
          content: body("write-structured"),
          structuredPatch: [],
          originalFile: null,
        },
      }),
      ...call(
        "read",
        "Read",
        { file_path: "/repo/src/lexer.ts" },
        body("read-text"),
        {
          type: "text",
          file: {
            filePath: "/repo/src/lexer.ts",
            content: body("read-structured"),
            numLines: 60,
            startLine: 1,
            totalLines: 60,
          },
        },
      ),
      ...call(
        "grep",
        "Grep",
        { pattern: "parse", output_mode: "content" },
        body("grep-text"),
        {
          mode: "content",
          content: `src/a.ts:1:parse\nsrc/a.ts:9:parse\n${body("grep-structured")}`,
          numFiles: 0,
          filenames: [],
        },
      ),
      // Two parallel results share one row, and one of them failed.
      assistant(
        use("ok", "Bash", { command: "pnpm lint" }),
        use("bad", "Bash", { command: "pnpm test" }),
      ),
      user([
        result("ok", body("parallel-ok")),
        result("bad", body("parallel-failure"), true),
      ]),
      ...call(
        "edit",
        "Edit",
        {
          file_path: "/repo/src/parser.ts",
          old_string: body("edit-old"),
          new_string: body("edit-new"),
        },
        body("edit-text"),
        {
          filePath: "/repo/src/parser.ts",
          oldString: body("edit-result-old"),
          newString: body("edit-result-new"),
          originalFile: body("edit-original"),
          structuredPatch: [
            {
              oldStart: 1,
              oldLines: 60,
              newStart: 1,
              newLines: 60,
              lines: body("edit-patch").split("\n"),
            },
          ],
        },
      ),
      ...call(
        "agent",
        "Task",
        {
          description: "Audit callers",
          prompt: body("agent-prompt"),
          subagent_type: "general-purpose",
        },
        [{ type: "text", text: body("agent-text") }],
        {
          status: "completed",
          prompt: body("agent-prompt-copy"),
          agentId: "a1b2c3",
          content: [{ type: "text", text: body("agent-structured") }],
          totalDurationMs: 1200,
          totalTokens: 4200,
          totalToolUseCount: 7,
        },
      ),
      ...call(
        "todo",
        "TodoWrite",
        {
          todos: [
            { content: "Parse", status: "in_progress", activeForm: "Parsing" },
          ],
        },
        body("plan"),
      ),
      ...call(
        "ask",
        "AskUserQuestion",
        {
          questions: [
            {
              question: "Which grammar?",
              header: "Grammar",
              options: [{ label: "A", description: "a" }],
              multiSelect: false,
            },
          ],
        },
        body("question"),
      ),
      ...call(
        "exit",
        "ExitPlanMode",
        { plan: body("exit-plan") },
        body("exit-plan-text"),
      ),
      ...call(
        "note",
        "Bash",
        { command: "acli capture" },
        `# acli: 1 +commentary\n${JSON.stringify({
          _acli: { commentary: [{ text: body("commentary") }] },
        })}`,
      ),
      assistant(text("Done with the first half.")),
      user("Continue"),
      ...call(
        "active",
        "Bash",
        { command: "pnpm build" },
        body("active-text"),
        shellResult(body("active-structured")),
      ),
      assistant(thinking("thought-2")),
      ...call(
        "interrupted",
        "Bash",
        { command: "sleep 100" },
        body("interrupted-text"),
        shellResult(body("interrupted-structured"), { interrupted: true }),
      ),
      assistant(thinking("thought-3")),
      assistant(use("pending", "Bash", { command: body("pending") })),
    ]);
    const outcome = await expectSameConversationView(window, "claude");
    expect(bodyTags(outcome.messages)).toEqual(
      [
        "prompt",
        "prose",
        "parallel-failure",
        "plan",
        "question",
        "exit-plan",
        "exit-plan-text",
        "commentary",
        "interrupted-text",
        "interrupted-structured",
        "thought-2",
        "thought-3",
        "signature-thought-2",
        "signature-thought-3",
        "pending",
      ].sort(),
    );
    // The reader sees counts of the complete output, not of what is left.
    const { items } = outcome.trimmed;
    expect(toolCall(items, "read").toolResult?.trimmedOutput).toMatchObject({
      lineCount: 60,
    });
    expect(toolCall(items, "grep").toolResult?.trimmedOutput).toMatchObject({
      matchCount: 2,
    });
    expect(
      outcome.trimmed.labels.find(({ id }) => id === "grep")?.activities,
    ).toEqual(outcome.full.labels.find(({ id }) => id === "grep")?.activities);
  });

  it("keeps shell polling linked to its command and its outcome", async () => {
    const running = (session: number, tag: string) =>
      `Chunk ID: a1\nWall time: 1.0 seconds\nProcess running with session ID ${session}\nOutput:\n${body(tag)}`;
    const exited = (code: number, tag: string) =>
      `Chunk ID: a2\nWall time: 2.5 seconds\nProcess exited with code ${code}\nOutput:\n${body(tag)}`;
    const start = (id: string, cmd: string) => ({
      type: "function_call",
      name: "exec_command",
      call_id: id,
      arguments: JSON.stringify({ cmd }),
    });
    const poll = (id: string, input: Record<string, unknown>) => ({
      type: "function_call",
      name: "write_stdin",
      call_id: id,
      arguments: JSON.stringify({ chars: "", ...input }),
    });
    const output = (id: string, value: string) => ({
      type: "function_call_output",
      call_id: id,
      output: value,
    });
    const window = readCodex([
      { type: "user_message", message: "Train it", client_id: "u1" },
      start("train", "python train.py"),
      output("train", running(7, "launch")),
      poll("poll-1", { session_id: 7 }),
      output("poll-1", running(7, "still-running")),
      poll("poll-2", { session_id: 7 }),
      output("poll-2", exited(0, "finished")),
      start("late", "make all"),
      output("late", running(8, "late-launch")),
      poll("late-poll", { session_id: 8 }),
      output("late-poll", exited(2, "late-failure")),
      // Only the shell envelope or the end event states these failures.
      start("envelope", "make check"),
      output("envelope", exited(3, "envelope-failure")),
      start("event", "make bench"),
      {
        type: "exec_command_end",
        call_id: "event",
        aggregated_output: body("event-failure"),
        exit_code: 4,
        status: "completed",
      },
      output("event", body("event-failure")),
      start("long", `make && echo ${"long ".repeat(800)}<<long-command>>`),
      output("long", exited(0, "long-output")),
      {
        type: "custom_tool_call",
        call_id: "patch",
        name: "apply_patch",
        input: `*** Begin Patch\n*** Update File: src/a.ts\n@@\n${body("patch").replace(/^/gm, "+")}\n*** Add File: src/b.ts\n+b\n*** End Patch`,
      },
      {
        type: "custom_tool_call_output",
        call_id: "patch",
        output: body("patch-result"),
      },
      {
        type: "function_call",
        name: "update_plan",
        call_id: "plan",
        arguments: JSON.stringify({
          plan: [{ step: "Train", status: "in_progress" }],
        }),
      },
      output("plan", body("plan")),
      {
        type: "message",
        id: "final",
        role: "assistant",
        content: [{ type: "output_text", text: body("final") }],
      },
    ]);
    const outcome = await expectSameConversationView(window, "codex");
    expect(bodyTags(outcome.messages)).toEqual(
      [
        // A launch that outlives its call is still pending in the view.
        "launch",
        "late-launch",
        "late-failure",
        "envelope-failure",
        "event-failure",
        "plan",
        "final",
      ].sort(),
    );
  });

  it("keeps a script's launch and detached waits whole until its outcome", async () => {
    const command = `./job.sh ${"--flag value ".repeat(200)}`;
    const detached = (cell: number, tag: string) =>
      `Script running with cell ID ${cell}\nWall time 10.0 seconds\nOutput:\n${body(tag)}`;
    const normalized = (
      id: string,
      role: "user" | "assistant",
      content: Block[],
      index: number,
    ) => ({ id, role, content, timestamp: at(index) });
    const window = [
      normalized("m0", "user", [text("Run it")], 0),
      normalized("m1", "assistant", [use("job", "Bash", { command })], 1),
      normalized("m2", "user", [result("job", detached(39, "cell-launch"))], 2),
      normalized(
        "m3",
        "assistant",
        [use("wait-1", "WriteStdin", { cell_id: "39" })],
        3,
      ),
      normalized(
        "m4",
        "user",
        [result("wait-1", detached(39, "cell-wait"))],
        4,
      ),
      normalized(
        "m5",
        "assistant",
        [use("wait-2", "WriteStdin", { cell_id: "39" })],
        5,
      ),
      normalized(
        "m6",
        "user",
        [result("wait-2", body("cell-failure"), true)],
        6,
      ),
    ];
    const outcome = await expectSameConversationView(window, "codex");
    expect(bodyTags(outcome.messages)).toEqual([
      "cell-failure",
      // The failed wait does not say that the job itself ended.
      "cell-launch",
      "cell-wait",
    ]);
    expect(toolCall(outcome.trimmed.items, "wait-1").toolInput).toMatchObject({
      linked_command: command,
    });
  });

  it("keeps work that is still running whole until its end is reported", async () => {
    const launch = (id: string, name: string, input: object, extra: object) =>
      call(id, name, input, body(`${id}-text`), {
        ...extra,
        [name === "Bash" ? "stdout" : "prompt"]: body(`${id}-result`),
      });
    const script = (id: string, cell: string, output: object) =>
      call(id, "Exec", { calls: [] }, "", [
        {
          type: "text",
          text: `Script running with cell ID ${cell}\nWall time 10.0 seconds\nOutput:\n`,
        },
        { type: "text", text: body(`${id}-print`) },
        {
          type: "text",
          text: JSON.stringify({
            chunk_id: "c",
            wall_time_seconds: 10,
            output: body(`${id}-chunk`),
            ...output,
          }),
        },
      ]);
    const background = { run_in_background: true };
    const window = await readClaude([
      user("Start everything"),
      ...launch(
        "server",
        "Bash",
        { command: "pnpm dev", ...background },
        { backgroundTaskId: "b1" },
      ),
      ...launch(
        "build",
        "Bash",
        { command: "pnpm build", ...background },
        { backgroundTaskId: "b2" },
      ),
      // This provider result alone says that the command moved on.
      ...launch(
        "implicit",
        "Bash",
        { command: "pnpm test" },
        { backgroundTaskId: "b3" },
      ),
      ...launch(
        "agent",
        "Task",
        { description: "Audit" },
        { status: "async_launched", agentId: "a1" },
      ),
      ...launch(
        "ended-agent",
        "Task",
        { description: "Survey" },
        { status: "async_launched", agentId: "a2" },
      ),
      ...script("detached", "4", { exit_code: 0 }),
      ...script("ended-script", "5", { session_id: 6 }),
      ...[{ cell_id: "5" }, { session_id: 6 }].flatMap((input, index) =>
        call(
          `wait-${index}`,
          "WriteStdin",
          input,
          `Process exited with code 0\nOutput:\n${body(`wait-${index}`)}`,
        ),
      ),
      ...["b2", "a2"].map((task) =>
        user(
          `<task-notification><task-id>${task}</task-id><status>completed</status></task-notification>`,
          { origin: { kind: "task-notification" } },
        ),
      ),
    ]);
    const { messages } = await expectSameConversationView(window, "claude");
    expect(bodyTags(messages)).toEqual(
      [
        "server-text",
        "server-result",
        "implicit-text",
        "implicit-result",
        "agent-text",
        "agent-result",
        "detached-print",
        "detached-chunk",
      ].sort(),
    );
  });

  it("keeps a running script whole when its result is plain text", async () => {
    const script = (id: string, cell: number) => [
      {
        type: "custom_tool_call",
        call_id: id,
        name: "exec",
        input:
          'const r = await Promise.all([tools.exec_command({"cmd":"pnpm lint"}), tools.exec_command({"cmd":"pnpm typecheck"})]); text(r.length);',
      },
      {
        type: "custom_tool_call_output",
        call_id: id,
        output: `Script running with cell ID ${cell}\nWall time 10.0 seconds\nOutput:\n${body(id)}`,
      },
    ];
    const window = readCodex([
      { type: "user_message", message: "Check it", client_id: "u1" },
      ...script("running", 12),
      ...script("ended", 13),
      {
        type: "function_call",
        name: "wait",
        call_id: "wait",
        arguments: JSON.stringify({ cell_id: "13" }),
      },
      {
        type: "function_call_output",
        call_id: "wait",
        output: `Process exited with code 0\nOutput:\n${body("wait")}`,
      },
    ]);
    const { messages, full } = await expectSameConversationView(
      window,
      "codex",
    );
    expect(toolCall(full.items, "running").toolName).toBe("Exec");
    expect(bodyTags(messages)).toEqual(["running"]);
  });

  it("never takes a provider's own fields for trim facts", async () => {
    const forged = {
      _trimmedOutput: { matchCount: 987, appUrls: ["http://localhost:1/"] },
    };
    const grep = { mode: "content", numFiles: 0, filenames: [] };
    const window = await readClaude([
      user("Search", { _bodyTrimmed: true }),
      assistant(use("small", "Grep", { pattern: "parse" })),
      user([{ ...result("small", "http://localhost:5173/"), ...forged }], {
        toolUseResult: { ...grep, content: "a.ts:1:parse" },
      }),
      assistant(
        use("large", "Grep", { pattern: "lex" }),
        use("failed", "Bash", { command: "ls" }),
      ),
      user([
        { ...result("large", body("large")), ...forged },
        { ...result("failed", "http://localhost:8080/", true), ...forged },
      ]),
    ]);
    // Neither the full response nor the trimmed one can carry them.
    expect(JSON.stringify(window)).not.toMatch(/987|_bodyTrimmed/);
    const outcome = await expectSameConversationView(window, "claude");
    expect(outcome.trimmed.labels[0]?.activities?.[0]?.detail).toBe(
      "Grep: parse → 1 match",
    );
    expect(
      outcome.messages.flatMap((message) =>
        sessionToolUrls(message as Message),
      ),
    ).toEqual(["http://localhost:5173/", "http://localhost:8080/"]);

    // An older or foreign server that sends them unmarked is not believed.
    const unmarked = {
      id: "r",
      role: "user",
      content: [{ ...result("t", "http://localhost:5173/"), ...forged }],
    } as unknown as Message;
    expect(sessionToolUrls(unmarked)).toEqual(["http://localhost:5173/"]);
  });

  it("leaves media, unpaired, repeated and unidentified results whole", async () => {
    const png = "iVBORw0KGgo".repeat(60);
    const claude = await readClaude([
      user("Look"),
      ...call("shot", "mcp__browser__screenshot", {}, [
        { type: "text", text: body("media-caption") },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: png },
        },
      ]),
      ...call("plain", "Read", { file_path: "/repo/a" }, body("plain")),
    ]);
    const withImage = await expectSameConversationView(claude, "claude");
    expect(bodyTags(withImage.messages)).toEqual(["media-caption"]);

    const dataUrl = `data:image/png;base64,${png}`;
    // This normalizer has already moved the bytes out of the result.
    const codex = readCodex([
      { type: "user_message", message: "Look", client_id: "u1" },
      {
        type: "function_call",
        name: "browser_shot",
        call_id: "moved",
        arguments: "{}",
      },
      {
        type: "function_call_output",
        call_id: "moved",
        output: `${body("moved-media")}\n${dataUrl}`,
      },
    ]);
    expect(JSON.stringify(codex)).not.toContain(png);
    const moved = await expectSameConversationView(codex, "codex");
    expect(bodyTags(moved.messages)).toEqual(["moved-media"]);

    const window = [
      { id: "u", role: "user", content: "Go", timestamp: at(0) },
      { id: "r0", role: "user", content: [result("gone", body("unpaired"))] },
      {
        id: "a1",
        role: "assistant",
        content: [
          use("inline", "Bash", { command: "plot" }),
          use("captured", "Bash", { command: "shot" }),
          use("twice", "Bash", { command: "retry" }),
          use("anonymous", "Bash", { command: "ls" }),
          { ...use("app", "mcp__maps__show", {}), _mcpApp: MCP_APP },
          use("routine", "Bash", { command: "pwd" }),
        ],
        timestamp: at(1),
      },
      {
        id: "r1",
        role: "user",
        content: [result("inline", `${dataUrl}\n${body("inline-media")}`)],
      },
      {
        id: "r2",
        role: "user",
        content: [result("captured", body("captured-media"))],
        toolResultMedia: [
          { mediaId: "m", mimeType: "image/png", toolCallId: "captured" },
        ],
      },
      {
        id: "r3",
        role: "user",
        content: [result("twice", body("first-result"))],
      },
      {
        id: "r4",
        role: "user",
        content: [result("twice", body("late-failure"), true)],
      },
      { role: "user", content: [result("anonymous", body("no-id"))] },
      { id: "r5", role: "user", content: [result("app", body("mcp-app"))] },
      {
        id: "r6",
        role: "user",
        content: [result("routine", body("routine"))],
      },
    ];
    const outcome = await expectSameConversationView(window, "claude");
    expect([...outcome.trimmedMessageIds]).toEqual(["r6"]);
    // The image gives its call a visible row of its own.
    expect(toolCall(outcome.trimmed.collapsed, "captured")).toMatchObject({
      toolResult: { media: [{ mediaId: "m" }] },
    });
    expect(bodyTags(outcome.messages)).toEqual(
      [
        "unpaired",
        "inline-media",
        "captured-media",
        "first-result",
        "late-failure",
        "no-id",
        "mcp-app",
      ].sort(),
    );
  });

  it("keeps the newest thoughts of every rewound branch", async () => {
    const thought = (tag: string, rewoundGroupId?: string) => ({
      id: tag,
      role: "assistant",
      content: [thinking(tag)],
      timestamp: at(1),
      ...(rewoundGroupId ? { rewoundGroupId } : {}),
    });
    const prompt = (id: string, rewoundGroupId?: string) => ({
      id,
      role: "user",
      content: `prompt ${id}`,
      timestamp: at(0),
      ...(rewoundGroupId ? { rewoundGroupId } : {}),
    });
    const window = [
      prompt("p1"),
      thought("main-old"),
      thought("main-previous"),
      prompt("p2", "group-a"),
      thought("a-old", "group-a"),
      thought("a-previous", "group-a"),
      thought("a-latest", "group-a"),
      prompt("p3", "group-b"),
      thought("b-only", "group-b"),
      prompt("p4"),
      {
        ...thought("main-latest"),
        content: [
          thinking("main-latest"),
          // Withheld thinking still carries its signature.
          { type: "thinking", thinking: "", signature: "s".repeat(4000) },
        ],
      },
    ];
    const outcome = await expectSameConversationView(window, "claude");
    expect(
      bodyTags(outcome.messages).filter((tag) => !tag.startsWith("signature")),
    ).toEqual(
      [
        "main-previous",
        "main-latest",
        "a-previous",
        "a-latest",
        "b-only",
      ].sort(),
    );
    expect(outcome.trimmedMessageIds).toEqual(
      new Set(["main-old", "a-old", "main-latest"]),
    );
  });

  it("reads Antigravity steps the same, with exit codes only in the output", async () => {
    const step = (
      index: number,
      source: string,
      type: string,
      fields: Record<string, unknown>,
    ) => ({
      step_index: index,
      source,
      type,
      status: "DONE",
      created_at: at(index),
      ...fields,
    });
    const planner = (index: number, name: string, args: object, extra = {}) =>
      step(index, "MODEL", "PLANNER_RESPONSE", {
        model: "gemini-4-hydrogen",
        tool_calls: [{ name, args }],
        ...extra,
      });
    const output = (index: number, content: string) =>
      step(index, "MODEL", "GENERIC", {
        content: `Created At: ${at(index)}\nCompleted At: ${at(index)}\n${content}`,
      });
    const records = [
      step(0, "USER_EXPLICIT", "USER_INPUT", {
        content: "<USER_REQUEST>\nFix the build\n</USER_REQUEST>",
      }),
      planner(
        1,
        "read_file",
        { Path: "/p/a.ts" },
        { thinking: body("agy-thought-1"), content: body("agy-prose", 5) },
      ),
      output(2, body("agy-read")),
      planner(3, "run_command", {
        CommandLine: "make",
        toolSummary: "Build the project",
      }),
      output(
        4,
        `Command exited with code 2.\nCommand output:\n${body("agy-failure")}`,
      ),
      planner(
        5,
        "write_file",
        { Path: "/p/b.ts", Content: body("agy-write") },
        { thinking: body("agy-thought-2", 8) },
      ),
      output(6, body("agy-write-result")),
      planner(
        7,
        "run_command",
        { CommandLine: "make" },
        { thinking: body("agy-thought-3", 8) },
      ),
      output(
        8,
        `Command exited with code 0.\nCommand output:\n${body("agy-success")}`,
      ),
      planner(9, "update_steps", {
        steps: [{ title: body("agy-plan"), status: "done" }],
      }),
      output(10, "ok"),
    ];
    async function* bytes() {
      yield Buffer.from(
        records.map((record) => `${JSON.stringify(record)}\n`).join(""),
      );
    }
    const projected = await projectAntigravityLog(
      antigravityLogLines(bytes()),
      { conversationId: SESSION, ownerLive: false },
    );
    if (projected.status === "unknown") throw new Error("Unreadable log");
    const outcome = await expectSameConversationView(
      projected.messages,
      "antigravity",
    );
    expect(bodyTags(outcome.messages)).toEqual(
      [
        "agy-prose",
        "agy-failure",
        "agy-plan",
        "agy-thought-2",
        "agy-thought-3",
      ].sort(),
    );
  });

  it("trims OpenCode tool parts block by block beside their prose", async () => {
    const tool = (
      id: string,
      name: string,
      input: unknown,
      status: string,
      fields: object,
    ) => ({
      id: `part-${id}`,
      messageID: "answer",
      sessionID: SESSION,
      type: "tool",
      tool: name,
      callID: id,
      state: { status, input, ...fields },
    });
    const messages = [
      {
        message: {
          id: "ask",
          sessionID: SESSION,
          role: "user",
          time: { created: START },
        },
        parts: [
          {
            id: "p0",
            messageID: "ask",
            sessionID: SESSION,
            type: "text",
            text: "Port it",
          },
        ],
      },
      {
        message: {
          id: "answer",
          sessionID: SESSION,
          role: "assistant",
          time: { created: START + 1000 },
        },
        parts: [
          {
            id: "p1",
            messageID: "answer",
            sessionID: SESSION,
            type: "text",
            text: body("oc-prose"),
          },
          tool(
            "oc-write",
            "write",
            { filePath: "/repo/a.ts", content: body("oc-write-input") },
            "completed",
            { output: body("oc-write-output") },
          ),
          tool("oc-bash", "bash", { command: "pnpm test" }, "completed", {
            output: body("oc-bash-output"),
          }),
          tool("oc-error", "bash", { command: "pnpm lint" }, "error", {
            error: body("oc-error"),
          }),
          tool(
            "oc-running",
            "write",
            { filePath: "/repo/b.ts", content: body("oc-running") },
            "running",
            {},
          ),
        ],
      },
    ] as OpenCodeSessionEntry[];
    const loaded = {
      summary: {
        id: SESSION,
        projectId: toUrlProjectId("/repo"),
        title: "Port",
        fullTitle: "Port",
        createdAt: at(0),
        updatedAt: at(1),
        messageCount: messages.length,
        ownership: { owner: "none" },
        provider: "opencode",
      },
      transcriptSnapshotUpdatedAt: at(1),
      data: { provider: "opencode", session: { messages } },
    } as LoadedSession;
    const outcome = await expectSameConversationView(
      normalizeSession(loaded).messages,
      "opencode",
    );
    expect(bodyTags(outcome.messages)).toEqual(
      ["oc-prose", "oc-error", "oc-running"].sort(),
    );
  });

  it("keeps the local app links printed in a large output", async () => {
    const requests = Array.from(
      { length: 200 },
      (_, index) => `GET http://localhost:5173/ 200 in ${index}ms`,
    ).join("\n");
    const output = `Local: http://localhost:5173/\nDocs: https://vite.dev/guide\n${requests}\nAPI on http://127.0.0.1:8080/v1, report https://yep.example/a/tok/index.html.\n${body("server-log")}`;
    const window = await readClaude([
      user("Serve it"),
      ...call("serve", "Bash", { command: "pnpm dev" }, output),
      ...call("blocks", "mcp__preview__start", { name: "app" }, [
        { type: "text", text: `${body("mcp-log")}\nhttp://[::1]:9000/x` },
      ]),
      assistant(text("It is running.")),
    ]);
    const outcome = await expectSameConversationView(window, "claude");
    expect(bodyTags(outcome.messages)).toEqual([]);
    // Omitted output is neither empty nor plausible, in either result shape.
    expect(JSON.stringify(outcome.messages)).toContain(
      '"content":[{"type":"text","text":"…"}]',
    );
    expect(outcome.trimmedChars).toBeLessThan(outcome.fullChars / 4);
    const summary = outcome.trimmed.collapsed.find(
      (item) => item.type === "conversation_activity",
    );
    // A call's messages are repeated for each of its rows; the links are not.
    expect([
      ...new Set(summary?.sourceMessages.flatMap(sessionToolUrls)),
    ]).toEqual([
      "http://localhost:5173/",
      "http://127.0.0.1:8080/v1",
      "https://yep.example/a/tok/index.html",
      "http://[::1]:9000/x",
    ]);
  });

  it("names an app by its last announced address, in its first place", async () => {
    const other = "http://localhost:3002/";
    const [name, address] = [
      "http://localhost:3001/",
      "http://127.0.0.1:3001/",
    ];
    const window = await readClaude([
      user("Serve it"),
      ...call(
        "serve",
        "Bash",
        { command: "pnpm dev" },
        [name, other, address, name, name, body("log"), name].join("\n"),
      ),
    ]);
    const { messages } = await expectSameConversationView(window, "claude");
    expect(bodyTags(messages)).toEqual([]);
    const trimmed = messages.at(-1) as Message;
    expect(sessionToolUrls(trimmed)).toEqual([name, other, address, name]);
    expect(shownAppLinks(trimmed).map(([, label]) => label)).toEqual([
      "localhost:3001",
      "localhost:3002",
    ]);
  });

  it("pairs a trimmed saved Codex call with its complete live copy", async () => {
    const turn = "turn-1";
    const cwd = "/repo";
    const script = `node scripts/build.mjs && node run.mjs ${"--flag value ".repeat(200)}`;
    // Alike far beyond the kept start, so only the complete input tells them
    // apart.
    const commands = [`${script}--target one`, `${script}--target two`];
    const saved = readCodex([
      { type: "user_message", message: "Build", client_id: "u1" },
      ...commands.flatMap((cmd, index) => [
        {
          type: "function_call",
          name: "exec_command",
          call_id: `saved-${index}`,
          arguments: JSON.stringify({ cmd, workdir: cwd }),
          internal_chat_message_metadata_passthrough: { turn_id: turn },
        },
        {
          type: "function_call_output",
          call_id: `saved-${index}`,
          output: body(`output-${index}`),
          internal_chat_message_metadata_passthrough: { turn_id: turn },
        },
      ]),
    ]);
    const live = commands.map((command, index) => {
      const [use] = convertNotificationToSDKMessages(
        {
          method: "item/completed",
          params: {
            threadId: "thread",
            turnId: turn,
            item: {
              id: `live-${index}`,
              type: "commandExecution",
              command: `/bin/zsh -lc '${command}'`,
              cwd,
              status: "completed",
              aggregatedOutput: "ok",
              exitCode: 0,
            },
          },
        },
        "thread",
        new Map(),
        createLiveEventState(),
      );
      const message = { ...use } as unknown as Message;
      // The converter stamps the present; this turn is in the past.
      return {
        ...message,
        timestamp: at(1 + index * 2),
        _codexToolCorrelation: {
          ...getCodexToolCorrelation(message),
          startedAt: at(1 + index * 2),
        },
      };
    });
    // The server links paths in a live command that the digest of a trimmed one
    // never saw.
    await augmentPersistedSessionMessages(live as unknown as ServerMessage[], {
      projectFileLinks: {
        projectId: "project",
        projectPath: cwd,
        index: {
          findExisting: async (paths) =>
            new Set(paths.filter((path) => path === "scripts/build.mjs")),
          has: async (path) => path === "scripts/build.mjs",
          knownFile: (path) => path === "scripts/build.mjs",
          release() {},
          sourceRevision: () => 1,
        },
      },
    });
    expect(JSON.stringify(live)).toContain("_projectPathLinks");
    const { messages, trimmedMessageIds } = await expectSameConversationView(
      saved,
      "codex",
    );
    expect(trimmedMessageIds).toContain("saved-0");
    const received = JSON.parse(JSON.stringify(messages)) as Message[];
    const identity = (message: Message | undefined) => {
      const content = message?.message?.content;
      const block = Array.isArray(content) ? content[0] : undefined;
      const found = message && block && codexCallIdentity(message, block);
      if (!found) throw new Error("No Codex call identity");
      return found;
    };
    const matches = [0, 1].map((index) =>
      live.map((message) =>
        isSameCodexCall(
          identity(message),
          identity(received.find(({ uuid }) => uuid === `saved-${index}`)),
        ),
      ),
    );
    expect(matches).toEqual([
      [true, false],
      [false, true],
    ]);
    const merged = reconcileCodexToolMessages([...live, ...received]);
    const calls = buildSessionDetailRenderItems({
      messages: merged,
      provider: "codex",
    }).filter((item) => item.type === "tool_call");
    expect(calls.map(({ id }) => id)).toEqual(["saved-0", "saved-1"]);
  });

  it("empties a result with no known label however its bulk is spread", async () => {
    const fields = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [
        `field${index}`,
        `<<field-${index}>> ${"y".repeat(60)}`,
      ]),
    );
    const window = await readClaude([
      user("Go"),
      ...call("wide", "mcp__crm__sync", fields, body("text"), fields),
    ]);
    const outcome = await expectSameConversationView(window, "claude");
    // Its input stays recognizable; short fields are not worth removing.
    expect(bodyTags(outcome.messages)).toHaveLength(60);
    expect(
      toolCall(outcome.trimmed.items, "wide").toolResult?.structured,
    ).toEqual({});
  });

  it("hydrates by merging complete messages back over a trimmed window", async () => {
    const window = await readClaude([
      user("Go"),
      ...call("a", "Read", { file_path: "/repo/a" }, body("a")),
      ...call("b", "Read", { file_path: "/repo/b" }, body("b")),
    ]);
    const { messages, trimmedMessageIds } = trimConversationBodies(window);
    const complete = new Map(
      window.map((message) => [getMessageId(message as never), message]),
    );
    const hydrated = messages.map((message) => {
      const id = getMessageId(message as never);
      return trimmedMessageIds.has(id ?? "") ? complete.get(id) : message;
    });
    expect(hydrated).toEqual(window);
  });
});

const MCP_APP = {
  server: "maps",
  tool: "show",
  resourceUri: "ui://maps/show",
  displayMode: "inline",
} as const;
