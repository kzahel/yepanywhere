import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAntigravitySummaries } from "./antigravity-store.js";

/**
 * One conversation, written as each provider stores it: four compactions,
 * and in every segment a prompt, old thinking, a long command output naming a
 * file, a long edit, a failed call, a tool-result image where the provider
 * has them, and a reply that uses the bare filename and a web citation.
 */
export type TrimFixtureProvider = "claude" | "codex" | "antigravity" | "pi";

export const SEGMENTS = [0, 1, 2, 3, 4] as const;
export const TRIM_FIXTURE_IDS: Record<TrimFixtureProvider, string> = {
  claude: "trimmed-claude",
  codex: "019d0000-0000-7000-8000-000000000199",
  antigravity: "c0ffee00-0000-4000-8000-000000000199",
  pi: "01a2998b-789b-72f3-9b73-31180bbcdb99",
};

/** A distinct valid PNG header per segment, so each capture has its own hash. */
export const pngData = (segment: number) =>
  Buffer.concat([
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    ),
    Buffer.alloc(900, segment + 1),
  ]).toString("base64");

export const sourceFile = (segment: number) => `src/deep/notes-${segment}.ts`;

/** In tool output only, so no visible text can link to it. */
export const unnamedFile = (segment: number) =>
  `src/hidden/unnamed-${segment}.ts`;

/** Renderers cache by content, so every written session has its own. */
let written = 0;

export const longBody = (segment: number, lines = 120) =>
  [
    `opened ${sourceFile(segment)} and ${unnamedFile(segment)}`,
    ...Array.from(
      { length: lines },
      (_, line) =>
        `const value${line} = "run ${written} segment ${segment} line ${line}";`,
    ),
  ].join("\n");

const citedPage = (segment: number) =>
  `Release notes ${segment} (https://example.com/release/${segment})\n【turn${segment}search0】\n${longBody(segment, 20)}`;

export const reply = (segment: number) =>
  `Segment ${segment}: see notes-${segment}.ts and \`${sourceFile(segment)}\`.\uE200cite\uE202turn${segment}search0\uE201`;

/** A failed call stays whole, so its body must not name the hidden file. */
const failedBody = (segment: number) =>
  `assertion failed\n`.repeat(segment + 40);

/** Rows a minute apart, so only the last few are near the live edge. */
const at = (step: number) =>
  new Date(Date.UTC(2026, 11, 1, 0, step)).toISOString();
const jsonl = (rows: readonly object[]) =>
  `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
const longThought = (segment: number) =>
  `Thought ${segment}. ${"I weigh the options again. ".repeat(30)}`;

export interface TrimFixtureStores {
  projectPath: string;
  claude: string;
  codex: string;
  pi: string;
  antigravity: string;
}

export function trimFixtureStores(root: string): TrimFixtureStores {
  return {
    projectPath: join(root, "project"),
    claude: join(root, "claude"),
    codex: join(root, "codex"),
    pi: join(root, "pi"),
    antigravity: join(root, "antigravity", "conversations"),
  };
}

export const claudeFixtureFile = (stores: TrimFixtureStores) =>
  join(
    stores.claude,
    "localhost",
    stores.projectPath.replace(/[/\\:]/g, "-"),
    `${TRIM_FIXTURE_IDS.claude}.jsonl`,
  );

async function writeClaude(stores: TrimFixtureStores): Promise<void> {
  const sessionId = TRIM_FIXTURE_IDS.claude;
  const rows: object[] = [];
  let parentUuid: string | null = null;
  const add = (uuid: string, type: string, fields: object) => {
    rows.push({
      type,
      uuid,
      parentUuid,
      cwd: stores.projectPath,
      sessionId,
      timestamp: at(rows.length),
      ...fields,
    });
    parentUuid = uuid;
  };
  const call = (id: string, name: string, input: object) =>
    add(`${id}-use`, "assistant", {
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id, name, input }],
      },
    });
  const result = (
    id: string,
    content: unknown,
    toolUseResult?: unknown,
    isError = false,
  ) =>
    add(`${id}-result`, "user", {
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: id, content, is_error: isError },
        ],
      },
      ...(toolUseResult === undefined ? {} : { toolUseResult }),
    });
  for (const n of SEGMENTS) {
    if (n > 0) {
      rows.push({
        type: "system",
        subtype: "compact_boundary",
        uuid: `compact-${n}`,
        parentUuid: null,
        logicalParentUuid: parentUuid,
        cwd: stores.projectPath,
        sessionId,
        timestamp: at(rows.length),
        content: "Conversation compacted",
      });
      parentUuid = `compact-${n}`;
    }
    add(`prompt-${n}`, "user", {
      message: { role: "user", content: `Prompt ${n}, about notes-${n}.ts` },
    });
    add(`think-${n}`, "assistant", {
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: longThought(n) }],
      },
    });
    call(`bash-${n}`, "Bash", { command: `cat ${sourceFile(n)}` });
    result(`bash-${n}`, longBody(n), {
      stdout: longBody(n),
      stderr: "",
      interrupted: false,
    });
    call(`search-${n}`, "WebSearch", { query: `release ${n}` });
    result(`search-${n}`, citedPage(n));
    call(`read-${n}`, "Read", { file_path: sourceFile(n) });
    result(`read-${n}`, longBody(n), {
      type: "text",
      file: {
        filePath: sourceFile(n),
        content: longBody(n),
        numLines: 121,
        startLine: 1,
        totalLines: 121,
      },
    });
    call(`edit-${n}`, "Edit", {
      file_path: sourceFile(n),
      old_string: longBody(n),
      new_string: longBody(n).replaceAll("const", "let"),
    });
    result(`edit-${n}`, "The file has been updated.");
    call(`failed-${n}`, "Edit", {
      file_path: sourceFile(n),
      old_string: failedBody(n),
      new_string: `${failedBody(n)}fixed`,
    });
    result(`failed-${n}`, "String to replace not found", undefined, true);
    call(`image-${n}`, "Read", { file_path: `shots/${n}.png` });
    result(
      `image-${n}`,
      [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: pngData(n) },
        },
      ],
      {
        type: "image",
        file: { base64: pngData(n), type: "image/png", originalSize: 970 },
      },
    );
    call(`task-${n}`, "TaskCreate", { subject: `Task ${n}` });
    result(`task-${n}`, `Task #${n + 1} created successfully: Task ${n}`, {
      task: { id: String(n + 1), subject: `Task ${n}` },
      taskId: String(n + 1),
    });
    add(`reply-${n}`, "assistant", {
      message: {
        role: "assistant",
        content: [{ type: "text", text: reply(n) }],
      },
    });
  }
  const file = claudeFixtureFile(stores);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, jsonl(rows));
}

async function writeCodex(stores: TrimFixtureStores): Promise<void> {
  const id = TRIM_FIXTURE_IDS.codex;
  const rows: object[] = [];
  const add = (type: string, payload: object) =>
    rows.push({ type, timestamp: at(rows.length), payload });
  add("session_meta", { id, cwd: stores.projectPath, timestamp: at(0) });
  // Large enough that the reader serves compaction windows, not the whole file.
  add("world_state", {
    full: true,
    state: { filler: "x".repeat(5 * 1024 * 1024) },
  });
  const call = (
    callId: string,
    name: string,
    args: object,
    output: unknown,
  ) => {
    add("response_item", {
      type: "function_call",
      name,
      call_id: callId,
      arguments: JSON.stringify(args),
    });
    add("response_item", {
      type: "function_call_output",
      call_id: callId,
      output,
    });
  };
  const shell = (body: string, exit = 0) =>
    `Chunk ID: a1\nWall time: 0.1 seconds\nProcess exited with code ${exit}\nOutput:\n${body}`;
  for (const n of SEGMENTS) {
    if (n > 0) add("compacted", { message: `compact ${n}` });
    add("event_msg", {
      type: "user_message",
      message: `Prompt ${n}, about notes-${n}.ts`,
    });
    add("response_item", {
      type: "reasoning",
      summary: [{ type: "summary_text", text: longThought(n) }],
    });
    call(
      `shell-${n}`,
      "exec_command",
      { cmd: `cat ${sourceFile(n)}` },
      shell(longBody(n)),
    );
    call(
      `cited-${n}`,
      "exec_command",
      { cmd: `fetch release ${n}` },
      shell(citedPage(n)),
    );
    const patch = `*** Begin Patch\n*** Update File: ${sourceFile(n)}\n@@\n${longBody(n).replace(/^/gm, "-")}\n${longBody(n, 121).replace(/^/gm, "+")}\n*** End Patch`;
    add("response_item", {
      type: "custom_tool_call",
      name: "apply_patch",
      call_id: `patch-${n}`,
      input: patch,
    });
    add("response_item", {
      type: "custom_tool_call_output",
      call_id: `patch-${n}`,
      output: JSON.stringify({ output: "Success", metadata: { exit_code: 0 } }),
    });
    call(
      `failed-${n}`,
      "exec_command",
      { cmd: `false ${n}` },
      shell(failedBody(n), 2),
    );
    call(`image-${n}`, "view_image", { path: `shots/${n}.png` }, [
      {
        type: "input_image",
        image_url: `data:image/png;base64,${pngData(n)}`,
      },
    ]);
    add("response_item", {
      type: "message",
      role: "assistant",
      id: `reply-${n}`,
      content: [{ type: "output_text", text: reply(n) }],
    });
  }
  await mkdir(stores.codex, { recursive: true });
  await writeFile(
    join(stores.codex, `rollout-2026-12-01T00-00-00-${id}.jsonl`),
    jsonl(rows),
  );
}

async function writePi(stores: TrimFixtureStores): Promise<void> {
  const id = TRIM_FIXTURE_IDS.pi;
  const rows: object[] = [
    {
      type: "session",
      id,
      version: 3,
      cwd: stores.projectPath,
      timestamp: at(0),
    },
  ];
  let parentId: string | null = null;
  const add = (rowId: string, type: string, fields: object) => {
    rows.push({
      type,
      id: rowId,
      parentId,
      timestamp: at(rows.length),
      ...fields,
    });
    parentId = rowId;
  };
  const message = (rowId: string, value: object) =>
    add(rowId, "message", { message: value });
  const call = (
    callId: string,
    name: string,
    args: object,
    content: object[],
    fields: object = {},
  ) => {
    message(`${callId}-use`, {
      role: "assistant",
      content: [{ type: "toolCall", id: callId, name, arguments: args }],
    });
    message(`${callId}-result`, {
      role: "toolResult",
      toolCallId: callId,
      toolName: name,
      content,
      ...fields,
    });
  };
  add("model", "model_change", { provider: "local", modelId: "vision" });
  for (const n of SEGMENTS) {
    if (n > 0)
      add(`compact-${n}`, "compaction", {
        summary: `Summary ${n}`,
        firstKeptEntryId: `reply-${n - 1}`,
        tokensBefore: 1000,
      });
    message(`prompt-${n}`, {
      role: "user",
      content: `Prompt ${n}, about notes-${n}.ts`,
    });
    message(`think-${n}`, {
      role: "assistant",
      content: [{ type: "thinking", thinking: longThought(n) }],
    });
    // Past the size below which the reader returns the whole transcript.
    call(`bash-${n}`, "bash", { command: `cat ${sourceFile(n)}` }, [
      { type: "text", text: longBody(n, 2500) },
    ]);
    call(`fetch-${n}`, "bash", { command: `fetch release ${n}` }, [
      { type: "text", text: citedPage(n) },
    ]);
    call(
      `edit-${n}`,
      "edit",
      {
        path: sourceFile(n),
        oldText: longBody(n),
        newText: longBody(n, 121),
      },
      [{ type: "text", text: "Edited" }],
    );
    call(
      `failed-${n}`,
      "bash",
      { command: `false ${n}` },
      [{ type: "text", text: failedBody(n) }],
      { isError: true },
    );
    call(`image-${n}`, "read", { path: `shots/${n}.png` }, [
      { type: "text", text: "Read image file" },
      { type: "image", data: pngData(n), mimeType: "image/png" },
    ]);
    message(`reply-${n}`, {
      role: "assistant",
      content: [{ type: "text", text: reply(n) }],
    });
  }
  const dir = join(stores.pi, "--project--");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `session_${id}.jsonl`), jsonl(rows));
}

async function writeAntigravity(stores: TrimFixtureStores): Promise<void> {
  const id = TRIM_FIXTURE_IDS.antigravity;
  const store = join(stores.antigravity, "..");
  const rows: object[] = [];
  const add = (source: string, type: string, fields: object) =>
    rows.push({
      step_index: rows.length,
      source,
      type,
      status: "DONE",
      created_at: at(rows.length),
      ...fields,
    });
  const call = (
    name: string,
    args: object,
    body: string,
    thinking?: string,
  ) => {
    add("MODEL", "PLANNER_RESPONSE", {
      ...(thinking ? { thinking } : {}),
      tool_calls: [{ name, args }],
    });
    add("MODEL", "GENERIC", {
      content: `Created At: ${at(0)}\nCompleted At: ${at(1)}\n${body}`,
    });
  };
  for (const n of SEGMENTS) {
    if (n > 0)
      add("SYSTEM", "CHECKPOINT", {
        content: `{{ CHECKPOINT ${n} }}\nSummary ${n}`,
      });
    add("USER_EXPLICIT", "USER_INPUT", {
      content: `<USER_REQUEST>\nPrompt ${n}, about notes-${n}.ts\n</USER_REQUEST>`,
    });
    call(
      "run_command",
      { CommandLine: `cat ${sourceFile(n)}` },
      `Command exited with code 0.\n\nCommand output:\n${longBody(n)}`,
      longThought(n),
    );
    call(
      "run_command",
      { CommandLine: `fetch release ${n}` },
      `Command exited with code 0.\n\nCommand output:\n${citedPage(n)}`,
    );
    call("read_file", { Path: sourceFile(n) }, longBody(n));
    call(
      "run_command",
      { CommandLine: `false ${n}` },
      `Command exited with code 2.\n\nCommand output:\n${failedBody(n)}`,
    );
    add("MODEL", "PLANNER_RESPONSE", { content: reply(n) });
  }
  const logs = join(store, "brain", id, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  await writeAntigravitySummaries(store, [{ id, cwd: stores.projectPath }]);
  await writeFile(join(stores.antigravity, `${id}.db`), "db");
  await writeFile(join(logs, "transcript_full.jsonl"), jsonl(rows));
}

export async function writeTrimFixture(
  provider: TrimFixtureProvider,
  stores: TrimFixtureStores,
): Promise<void> {
  written += 1;
  await mkdir(join(stores.projectPath, "src", "deep"), { recursive: true });
  await mkdir(join(stores.projectPath, "src", "hidden"), { recursive: true });
  for (const segment of SEGMENTS)
    for (const file of [sourceFile(segment), unnamedFile(segment)])
      await writeFile(join(stores.projectPath, file), longBody(segment));
  const write = {
    claude: writeClaude,
    codex: writeCodex,
    pi: writePi,
    antigravity: writeAntigravity,
  }[provider];
  await write(stores);
}
