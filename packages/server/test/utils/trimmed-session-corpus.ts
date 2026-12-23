import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeAntigravitySummaries } from "./antigravity-store.js";
import {
  pngData,
  type TrimFixtureProvider,
  type TrimFixtureStores,
} from "./trimmed-session-fixtures.js";

/**
 * Large deterministic sessions for the trimmed-detail acceptance run
 * (packages/client/scripts/trimmed-detail-acceptance.ts). One provider-neutral
 * script of steps is encoded as each provider stores it on disk, so the
 * production readers normalize it. Text is generated; nothing is copied from a
 * real transcript.
 */
export const CORPUS_PROVIDERS: readonly TrimFixtureProvider[] = [
  "claude",
  "codex",
  "antigravity",
  "pi",
];

/**
 * `mixed`: ordinary turns. `autonomous` and `long-turn`: almost everything in
 * one turn, the second small enough for a browser to show all of its rows.
 * `features`: rows the view must not fold. `deep`: many compactions. `live`:
 * a copy of `mixed` that a run may append to. `warmup`: never measured.
 */
export type CorpusKind =
  | "mixed"
  | "autonomous"
  | "long-turn"
  | "features"
  | "deep"
  | "live"
  | "warmup";

type CorpusTool =
  | "shell"
  | "read"
  | "search"
  | "edit"
  | "plan"
  | "question"
  | "image"
  | "background"
  | "commentary";

export type CorpusStep =
  | { type: "compact" }
  | { type: "prompt"; text: string }
  | { type: "thinking"; text: string }
  | { type: "reply"; text: string }
  | {
      type: "call";
      tool: CorpusTool;
      path: string;
      body: string;
      failed?: boolean;
    };

export interface CorpusSession {
  provider: TrimFixtureProvider;
  kind: CorpusKind;
  id: string;
  file: string;
  /** The last reply's opening words, for telling that a page has settled. */
  lastReply: string;
  /** Append steps in the provider's format, as its CLI would. */
  append(steps: readonly CorpusStep[]): Promise<void>;
}

/** Message counts per session; compactions fall between turns. */
export type CorpusScale = Partial<
  Record<Exclude<CorpusKind, "warmup">, number>
>;

const PROJECT_FILES = 60;
const projectFile = (index: number) =>
  `src/area${index % 6}/module-${index % PROJECT_FILES}.ts`;

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS =
  "session message window provider reader index transcript cursor batch render token stream queue worker result cache folder branch socket retry signal header column buffer parser record handle filter segment commit snapshot listener deadline limit policy project update".split(
    " ",
  );

/** Generated text that compresses about as well as code and command output. */
class Text {
  private readonly random: () => number;
  constructor(seed: number) {
    this.random = prng(seed);
  }
  below(limit: number): number {
    return Math.floor(this.random() * limit);
  }
  word(): string {
    return WORDS[this.below(WORDS.length)]!;
  }
  sentence(): string {
    const words = Array.from({ length: 8 + this.below(10) }, () => this.word());
    return `The ${words.join(" ")}.`;
  }
  prose(characters: number): string {
    let text = this.sentence();
    while (text.length < characters)
      text += `${this.below(5) === 0 ? "\n\n" : " "}${this.sentence()}`;
    return text;
  }
  private line(index: number): string {
    const [a, b, c] = [this.word(), this.word(), this.word()];
    const n = this.below(100_000);
    // Links to project files were 1-10% of the measured responses.
    if (this.below(40) === 0)
      return `${projectFile(n)}:${n % 900}: ${a} ${b} ${c}`;
    return [
      `  const ${a}${index} = await ${b}.${c}(${a}, { ${c}: ${n} });`,
      `  if (${a}.${b} !== ${n}) throw new Error("${c} ${a} did not settle");`,
      ` ✓ ${a} ${b} keeps the ${c} (${n % 400} ms)`,
      `[${n}] ${a} ${b}: ${c} ${this.word()} ${this.word()}`,
    ][this.below(4)]!;
  }
  /** 2.3 KB on average: many short outputs beside a minority of long ones. */
  body(): string {
    const roll = this.random();
    const size =
      roll < 0.45
        ? 40 + this.below(350)
        : roll < 0.85
          ? 750 + this.below(2500)
          : 4500 + this.below(10_000);
    return this.lines(size);
  }
  lines(characters: number): string {
    const lines: string[] = [];
    for (let length = 0; length < characters; ) {
      const line = this.line(lines.length);
      lines.push(line);
      length += line.length + 1;
    }
    return lines.join("\n");
  }
  signature(): string {
    return Array.from({ length: 600 }, () =>
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charAt(
        this.below(64),
      ),
    ).join("");
  }
}

/**
 * The percentage of routine calls that read or edit a file; one in seven
 * searches and the rest run commands. With the body sizes above, complete
 * windows weigh about 3 KB per message for Codex and 2.5 KB for Antigravity,
 * near the 2.3 and 2.8-3.1 KB of real ones (docs/research/199). There is no such
 * breakdown for Claude and Pi, so theirs is assumed.
 */
const ROUTINE: Record<TrimFixtureProvider, { read: number; edit: number }> = {
  claude: { read: 30, edit: 15 },
  codex: { read: 2, edit: 3 },
  antigravity: { read: 47, edit: 18 },
  pi: { read: 30, edit: 15 },
};

function routineTool(provider: TrimFixtureProvider, text: Text): CorpusTool {
  const { read, edit } = ROUTINE[provider];
  const roll = text.below(100);
  if (roll < read) return "read";
  if (roll < read + edit) return "edit";
  return roll < read + edit + 14 ? "search" : "shell";
}

/** A turn of about `messages` messages; a call is two of them. */
function turn(
  text: Text,
  provider: TrimFixtureProvider,
  label: string,
  messages: number,
  extras: readonly CorpusStep[] = [],
): CorpusStep[] {
  const steps: CorpusStep[] = [
    { type: "prompt", text: `${label}: ${text.prose(120)}` },
  ];
  let count = 2 + extras.length * 2;
  const pending = [...extras];
  for (let index = 0; count < messages || pending.length > 0; index += 1) {
    // Codex summaries are one short line; the others think at length.
    if (index % 6 === 0) {
      steps.push({
        type: "thinking",
        text: text.prose(provider === "codex" ? 60 : 500),
      });
      count += 1;
    }
    const extra = index % 3 === 1 ? pending.shift() : undefined;
    if (extra) {
      steps.push(extra);
      continue;
    }
    const tool = routineTool(provider, text);
    steps.push({
      type: "call",
      tool,
      path: projectFile(text.below(PROJECT_FILES)),
      body: tool === "edit" ? text.lines(900) : text.body(),
    });
    count += 2;
    if (index % 25 === 24) {
      steps.push({ type: "reply", text: text.prose(250) });
      count += 1;
    }
  }
  steps.push({ type: "reply", text: `${label} reply. ${text.prose(600)}` });
  return steps;
}

function script(
  provider: TrimFixtureProvider,
  kind: CorpusKind,
  messages: number,
  text: Text,
): CorpusStep[] {
  const turns = (count: number, compactEvery = 0) =>
    Array.from({ length: count }, (_, n) => [
      ...(compactEvery && n > 0 && n % compactEvery === 0
        ? [{ type: "compact" } as const]
        : []),
      ...turn(text, provider, `Turn ${n}`, Math.round(messages / count)),
    ]).flat();
  if (kind === "deep") return turns(Math.max(30, Math.round(messages / 30)), 5);
  if (kind === "autonomous" || kind === "long-turn") {
    const long = turn(text, provider, "Turn 2", messages - 40);
    // One compaction inside the turn still leaves all of it in the window.
    long.splice(Math.floor(long.length / 2), 0, { type: "compact" });
    return [
      ...turn(text, provider, "Turn 0", 20),
      ...turn(text, provider, "Turn 1", 20),
      ...long,
    ];
  }
  if (kind !== "features") return turns(Math.min(20, Math.ceil(messages / 12)));
  const count = Math.max(4, Math.round(messages / 30));
  return Array.from({ length: count }, (_, n) => {
    const call = (tool: CorpusTool, failed = false): CorpusStep => ({
      type: "call",
      tool,
      path: tool === "image" ? `shots/${n}.png` : projectFile(n),
      body: text.lines(1200),
      ...(failed ? { failed } : {}),
    });
    return turn(text, provider, `Turn ${n}`, 30, [
      call("shell", true),
      call("plan"),
      // The Antigravity log and Pi have no equivalent of these two.
      ...(provider === "antigravity" ? [] : [call("image")]),
      ...(provider === "pi" ? [] : [call("question")]),
      call("background"),
      call("commentary"),
    ]);
  }).flat();
}

const commentary = (body: string) =>
  `# acli: 1 +commentary\n${JSON.stringify({ _acli: { commentary: [{ text: "A capture the reader should see" }] }, body })}`;
const command = (step: { path: string }) => `pnpm test ${step.path}`;
const PLAN = ["Read the code", "Change it", "Verify"];
const QUESTION = {
  question: "Which approach should be used?",
  header: "Approach",
  options: [
    { label: "Small", description: "Change one module" },
    { label: "Large", description: "Change every module" },
  ],
  multiSelect: false,
};
const START = Date.UTC(2026, 10, 20);
/** Between stored rows, so only a session's last few are recent ones. */
const STEP_MS = 15_000;

type Encoder = (step: CorpusStep) => object[];

function claudeEncoder(id: string, cwd: string, text: Text): Encoder {
  let parentUuid: string | null = null;
  let count = 0;
  const row = (type: string, fields: object) => {
    const uuid = `00000000-0000-4000-8000-${String(count).padStart(12, "0")}`;
    const value = {
      type,
      uuid,
      parentUuid,
      cwd,
      sessionId: id,
      timestamp: new Date(START + count * STEP_MS).toISOString(),
      ...fields,
    };
    count += 1;
    parentUuid = uuid;
    return value;
  };
  const say = (...content: object[]) =>
    row("assistant", {
      message: {
        id: `message-${count}`,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-6",
        content,
      },
    });
  const call = (
    name: string,
    input: object,
    content: unknown,
    toolUseResult?: unknown,
    failed = false,
  ) => {
    const toolId = `toolu_${count}`;
    return [
      say({ type: "tool_use", id: toolId, name, input }),
      row("user", {
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolId,
              content,
              ...(failed ? { is_error: true } : {}),
            },
          ],
        },
        ...(toolUseResult === undefined ? {} : { toolUseResult }),
      }),
    ];
  };
  const shell = (stdout: string, extra = {}) => ({
    stdout,
    stderr: "",
    interrupted: false,
    isImage: false,
    ...extra,
  });
  return (step) => {
    if (step.type === "compact") {
      const logicalParentUuid = parentUuid;
      return [
        row("system", {
          subtype: "compact_boundary",
          content: "Conversation compacted",
          parentUuid: null,
          logicalParentUuid,
        }),
      ];
    }
    if (step.type === "prompt")
      return [row("user", { message: { role: "user", content: step.text } })];
    if (step.type === "thinking")
      return [
        say({
          type: "thinking",
          thinking: step.text,
          signature: text.signature(),
        }),
      ];
    if (step.type === "reply") return [say({ type: "text", text: step.text })];
    const { body } = step;
    const filePath = join(cwd, step.path);
    switch (step.tool) {
      case "read":
        return call(
          "Read",
          { file_path: filePath },
          body
            .split("\n")
            .map((line, index) => `${String(index + 1).padStart(6)}→${line}`)
            .join("\n"),
          {
            type: "text",
            file: {
              filePath,
              content: body,
              numLines: body.split("\n").length,
              startLine: 1,
              totalLines: body.split("\n").length,
            },
          },
        );
      case "search":
        return call(
          "Grep",
          { pattern: "settle", output_mode: "content" },
          body,
          {
            mode: "content",
            numFiles: 0,
            filenames: [],
            content: body,
            numLines: body.split("\n").length,
          },
        );
      case "edit": {
        const newString = body.replaceAll("const", "let");
        const lines = body.split("\n");
        return call(
          "Edit",
          { file_path: filePath, old_string: body, new_string: newString },
          `The file ${filePath} has been updated.`,
          {
            filePath,
            oldString: body,
            newString,
            originalFile: `${body}\n${body}`,
            structuredPatch: [
              {
                oldStart: 1,
                oldLines: lines.length,
                newStart: 1,
                newLines: lines.length,
                lines: [
                  ...lines.map((line) => `-${line}`),
                  ...newString.split("\n").map((line) => `+${line}`),
                ],
              },
            ],
            userModified: false,
            replaceAll: false,
          },
        );
      }
      case "plan":
        return call(
          "TodoWrite",
          {
            todos: PLAN.map((content, index) => ({
              content,
              activeForm: content,
              status: index === 0 ? "completed" : "pending",
            })),
          },
          "Todos have been modified successfully.",
        );
      case "question":
        return call(
          "AskUserQuestion",
          { questions: [QUESTION] },
          `User has answered your questions: "${QUESTION.question}"="Small".`,
          { questions: [QUESTION], answers: { [QUESTION.question]: "Small" } },
        );
      case "image": {
        const data = pngData(count);
        return call(
          "Read",
          { file_path: filePath },
          [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data },
            },
          ],
          {
            type: "image",
            file: { base64: data, type: "image/png", originalSize: 970 },
          },
        );
      }
      case "background": {
        const taskId = `b${count}`;
        const launch = call(
          "Bash",
          { command: command(step), run_in_background: true },
          `Command running in background with ID: ${taskId}`,
          shell("", { backgroundTaskId: taskId }),
        );
        return [
          ...launch,
          row("user", {
            origin: { kind: "task-notification" },
            message: {
              role: "user",
              content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n<summary>Background command "${command(step)}" completed (exit code 0)</summary>\n</task-notification>`,
            },
          }),
        ];
      }
      default: {
        const output = step.tool === "commentary" ? commentary(body) : body;
        return call(
          "Bash",
          { command: command(step), description: `Test ${step.path}` },
          step.failed ? `Exit code 1\n${output}` : output,
          step.failed ? `Error: Exit code 1\n${output}` : shell(output),
          step.failed,
        );
      }
    }
  };
}

function codexEncoder(): Encoder {
  let count = 0;
  const row = (type: string, payload: object) => ({
    type,
    timestamp: new Date(START + count++ * STEP_MS).toISOString(),
    payload,
  });
  const item = (payload: object) => row("response_item", payload);
  const call = (name: string, args: object, output: unknown) => {
    const call_id = `call_${count}`;
    return [
      item({
        type: "function_call",
        name,
        call_id,
        arguments: JSON.stringify(args),
      }),
      item({ type: "function_call_output", call_id, output }),
    ];
  };
  const shell = (body: string, state = "exited with code 0") =>
    `Chunk ID: a1b2\nWall time: 0.4 seconds\nProcess ${state}\nOutput:\n${body}`;
  return (step) => {
    if (step.type === "compact")
      return [row("compacted", { message: "Summary" })];
    if (step.type === "prompt")
      return [row("event_msg", { type: "user_message", message: step.text })];
    if (step.type === "thinking")
      return [
        item({
          type: "reasoning",
          summary: [{ type: "summary_text", text: step.text }],
        }),
      ];
    if (step.type === "reply")
      return [
        item({
          type: "message",
          role: "assistant",
          id: `msg_${count}`,
          content: [{ type: "output_text", text: step.text }],
        }),
      ];
    const { body } = step;
    switch (step.tool) {
      case "edit": {
        const call_id = `call_${count}`;
        const [before, after] = [
          body.replace(/^/gm, "-"),
          body.replaceAll("const", "let").replace(/^/gm, "+"),
        ];
        return [
          item({
            type: "custom_tool_call",
            name: "apply_patch",
            call_id,
            input: `*** Begin Patch\n*** Update File: ${step.path}\n@@\n${before}\n${after}\n*** End Patch`,
          }),
          item({
            type: "custom_tool_call_output",
            call_id,
            output: JSON.stringify({
              output: `Success. Updated the following files:\nM ${step.path}\n`,
              metadata: { exit_code: 0, duration_seconds: 0 },
            }),
          }),
        ];
      }
      case "plan":
        return call(
          "update_plan",
          {
            plan: PLAN.map((name, index) => ({
              step: name,
              status: index === 0 ? "completed" : "pending",
            })),
          },
          "Plan updated",
        );
      case "question":
        return call(
          "request_user_input",
          { questions: [{ id: "approach", ...QUESTION }] },
          JSON.stringify({ answers: { approach: { answers: ["Small"] } } }),
        );
      case "image":
        return call("view_image", { path: step.path }, [
          {
            type: "input_image",
            image_url: `data:image/png;base64,${pngData(count)}`,
          },
        ]);
      case "background": {
        const session = 1000 + count;
        return [
          ...call(
            "exec_command",
            { cmd: command(step) },
            shell("Started", `running with session ID ${session}`),
          ),
          ...call(
            "write_stdin",
            { session_id: session, chars: "" },
            shell(body),
          ),
        ];
      }
      default: {
        const cmd = {
          read: `sed -n '1,200p' ${step.path}`,
          search: "rg -n settle src",
          shell: command(step),
          commentary: `acli capture ${step.path}`,
        }[step.tool];
        return call(
          "exec_command",
          { cmd },
          shell(
            step.tool === "commentary" ? commentary(body) : body,
            step.failed ? "exited with code 1" : undefined,
          ),
        );
      }
    }
  };
}

function antigravityEncoder(): Encoder {
  let count = 0;
  let thinking: string | undefined;
  const row = (source: string, type: string, fields: object) => {
    const step_index = count++;
    return {
      step_index,
      source,
      type,
      status: "DONE",
      created_at: new Date(START + step_index * STEP_MS)
        .toISOString()
        .replace(".000Z", "Z"),
      ...fields,
    };
  };
  // Thinking is stored on the planner step whose call or reply it led to.
  const planner = (fields: object) => {
    const value = row("MODEL", "PLANNER_RESPONSE", {
      ...(thinking ? { thinking } : {}),
      ...fields,
    });
    thinking = undefined;
    return value;
  };
  const call = (name: string, args: object, content: string) => [
    planner({ tool_calls: [{ name, args }] }),
    row("MODEL", "GENERIC", {
      content: `Created At: 2026-11-20T00:00:00Z\nCompleted At: 2026-11-20T00:00:01Z\n${content}`,
    }),
  ];
  const shell = (body: string, code = 0) =>
    `Command exited with code ${code}.\n\nCommand output:\n${body}`;
  return (step) => {
    if (step.type === "compact")
      return [
        row("SYSTEM", "CHECKPOINT", { content: "{{ CHECKPOINT }}\nSummary" }),
      ];
    if (step.type === "prompt")
      return [
        row("USER_EXPLICIT", "USER_INPUT", {
          content: `<USER_REQUEST>\n${step.text}\n</USER_REQUEST>`,
        }),
      ];
    if (step.type === "thinking") {
      thinking = step.text;
      return [];
    }
    if (step.type === "reply") return [planner({ content: step.text })];
    const { body } = step;
    switch (step.tool) {
      case "read":
        return call("read_file", { Path: step.path }, body);
      case "edit":
        return call(
          "edit_file",
          {
            Path: step.path,
            Target: body,
            Replacement: body.replaceAll("const", "let"),
          },
          `Edited ${step.path}`,
        );
      case "plan":
        return call(
          "update_steps",
          {
            steps: PLAN.map((title, index) => ({
              title,
              status: index === 0 ? "done" : "pending",
            })),
          },
          "ok",
        );
      case "question":
        return call(
          "ask_question",
          {
            questions: [
              {
                question: QUESTION.question,
                options: QUESTION.options.map(({ label }) => label),
              },
            ],
          },
          "A1: Small",
        );
      default:
        return call(
          "run_command",
          {
            CommandLine:
              step.tool === "search" ? "rg -n settle src" : command(step),
            ...(step.tool === "background" ? { WaitMs: 500 } : {}),
          },
          shell(
            step.tool === "commentary" ? commentary(body) : body,
            step.failed ? 1 : 0,
          ),
        );
    }
  };
}

function piEncoder(id: string, cwd: string): Encoder {
  let count = 0;
  let parentId: string | null = null;
  const row = (type: string, fields: object) => {
    const rowId = `row-${count}`;
    const value = {
      type,
      id: rowId,
      parentId,
      timestamp: new Date(START + count * STEP_MS).toISOString(),
      ...fields,
    };
    count += 1;
    parentId = rowId;
    return value;
  };
  const message = (value: object) => row("message", { message: value });
  const call = (
    name: string,
    args: object,
    content: object[],
    failed = false,
  ) => {
    const toolCallId = `call-${count}`;
    return [
      message({
        role: "assistant",
        content: [{ type: "toolCall", id: toolCallId, name, arguments: args }],
      }),
      message({
        role: "toolResult",
        toolCallId,
        toolName: name,
        content,
        ...(failed ? { isError: true } : {}),
      }),
    ];
  };
  const output = (text: string) => [{ type: "text", text }];
  let started = false;
  const header = () => {
    if (started) return [];
    started = true;
    return [
      {
        type: "session",
        id,
        version: 3,
        cwd,
        timestamp: new Date(START).toISOString(),
      },
      row("model_change", { provider: "local", modelId: "vision" }),
    ];
  };
  const encode: Encoder = (step) => {
    if (step.type === "compact")
      return [
        row("compaction", {
          summary: "Summary",
          firstKeptEntryId: parentId,
          tokensBefore: 1000,
        }),
      ];
    if (step.type === "prompt")
      return [message({ role: "user", content: step.text })];
    if (step.type === "thinking")
      return [
        message({
          role: "assistant",
          content: [{ type: "thinking", thinking: step.text }],
        }),
      ];
    if (step.type === "reply")
      return [message({ role: "assistant", content: output(step.text) })];
    const { body } = step;
    switch (step.tool) {
      case "read":
        return call("read", { path: step.path }, output(body));
      case "edit":
        return call(
          "edit",
          {
            path: step.path,
            oldText: body,
            newText: body.replaceAll("const", "let"),
          },
          output("Edited"),
        );
      case "image":
        return call("read", { path: step.path }, [
          { type: "text", text: "Read image file" },
          { type: "image", data: pngData(count), mimeType: "image/png" },
        ]);
      default:
        return call(
          "bash",
          {
            command:
              {
                search: "rg -n settle src",
                plan: "cat PLAN.md",
                background: `${command(step)} &`,
              }[step.tool as string] ?? command(step),
          },
          output(step.tool === "commentary" ? commentary(body) : body),
          step.failed,
        );
    }
  };
  return (step) => [...header(), ...encode(step)];
}

const jsonl = (rows: readonly object[]) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");

/** Write every session of every provider, and the files their tools name. */
export async function writeTrimmedCorpus(
  stores: TrimFixtureStores,
  scale: CorpusScale,
  providers: readonly TrimFixtureProvider[] = CORPUS_PROVIDERS,
): Promise<CorpusSession[]> {
  const { projectPath: cwd } = stores;
  const files = new Text(1);
  for (let index = 0; index < PROJECT_FILES; index += 1) {
    const file = join(cwd, projectFile(index));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, files.lines(2000));
  }
  const kinds = [...Object.entries(scale), ["warmup", 40]] as [
    CorpusKind,
    number,
  ][];
  const sessions: CorpusSession[] = [];
  for (const [p, provider] of CORPUS_PROVIDERS.entries()) {
    if (!providers.includes(provider)) continue;
    for (const [k, [kind, messages]] of kinds.entries()) {
      const id = `019d0000-0000-7000-8000-0000000${p}${k}199`;
      const text = new Text(1000 * (p + 1) + k);
      const file = {
        claude: join(
          stores.claude,
          "localhost",
          cwd.replace(/[/\\:]/g, "-"),
          `${id}.jsonl`,
        ),
        codex: join(stores.codex, `rollout-2026-11-20T00-00-00-${id}.jsonl`),
        antigravity: join(
          stores.antigravity,
          "..",
          "brain",
          id,
          ".system_generated",
          "logs",
          "transcript_full.jsonl",
        ),
        pi: join(stores.pi, "--project--", `session_${id}.jsonl`),
      }[provider];
      const encode = {
        claude: () => claudeEncoder(id, cwd, text),
        codex: codexEncoder,
        antigravity: antigravityEncoder,
        pi: () => piEncoder(id, cwd),
      }[provider]();
      const steps = script(provider, kind, messages, text);
      const header =
        provider === "codex"
          ? [
              {
                type: "session_meta",
                timestamp: new Date(START).toISOString(),
                payload: { id, cwd, timestamp: new Date(START).toISOString() },
              },
            ]
          : [];
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, jsonl([...header, ...steps.flatMap(encode)]));
      if (provider === "antigravity") {
        await mkdir(stores.antigravity, { recursive: true });
        await writeFile(join(stores.antigravity, `${id}.db`), "db");
      }
      const last = steps.at(-1);
      if (last?.type !== "reply") throw new Error("A session ends on a reply");
      sessions.push({
        provider,
        kind,
        id,
        file,
        lastReply: last.text.slice(0, 40),
        append: (more) => appendFile(file, jsonl(more.flatMap(encode))),
      });
    }
  }
  await writeAntigravitySummaries(
    join(stores.antigravity, ".."),
    sessions
      .filter(({ provider }) => provider === "antigravity")
      .map(({ id }) => ({ id, cwd })),
  );
  return sessions;
}
