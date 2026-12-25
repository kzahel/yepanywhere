import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { UrlProjectId } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLogger } from "../../../src/logging/logger.js";
import type { StreamAugmenter } from "../../../src/augments/index.js";
import { PiSessionReader } from "../../../src/sessions/pi-reader.js";
import { createSessionSubscription } from "../../../src/subscriptions.js";
import type { Process } from "../../../src/supervisor/Process.js";
import type { ProcessEvent } from "../../../src/supervisor/types.js";
import { transcriptMessages } from "../../sessions/provider-session-fixtures.js";
import { MessageQueue } from "../../../src/sdk/messageQueue.js";
import {
  isUnsavedPiEffortRetryNotice,
  PI_EFFORT_RETRY_COMMAND,
} from "../../../src/sdk/providers/pi-effort-retry.js";
import {
  attachJsonlLineReader,
  PiRpcClient,
} from "../../../src/sdk/providers/pi-rpc-client.js";
import {
  PiProvider,
  piVersionUsesAgentSettled,
} from "../../../src/sdk/providers/pi.js";
import {
  createPiStreamState,
  mapPiEvent,
} from "../../../src/sdk/providers/pi-event-mapping.js";
import {
  createPiThinkingState,
  type PiThinkingState,
  mapPiModels,
  piSlashCommands,
  setPiEffort,
  setPiMaxThinkingTokens,
} from "../../../src/sdk/providers/pi-controls.js";
import { loweredEffortForRejection } from "../../../src/sdk/providers/pi-refused-turn.js";
import { runPiSession } from "../../../src/sdk/providers/pi-session-loop.js";
import { PI_USER_TURN_COMMAND } from "../../../src/sdk/providers/pi-user-turns.js";
import type { StartSessionOptions } from "../../../src/sdk/providers/types.js";
import type { SDKMessage } from "../../../src/sdk/types.js";

type PiEvent = { type: string; [key: string]: unknown };

const originalPiEnv = {
  PI_EXECUTABLE: process.env.PI_EXECUTABLE,
  PI_PATH: process.env.PI_PATH,
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(originalPiEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function eventMapper(
  terminalEvent: "agent_end" | "agent_settled",
  sessionId = "pi-session",
  now: () => number = Date.now,
) {
  const stream = createPiStreamState(terminalEvent);
  return (event: PiEvent) => mapPiEvent(event, sessionId, stream, now);
}

describe("PiProvider event mapping", () => {
  it("keeps an unlaunchable explicit path authoritative", async () => {
    process.env.PI_EXECUTABLE = process.execPath;
    const provider = new PiProvider({
      piPath: `${process.execPath}.missing-pi`,
    });

    await expect(provider.isInstalled()).resolves.toBe(false);
  });

  it("selects the terminal event from the Pi version boundary", () => {
    expect(piVersionUsesAgentSettled("0.80.3")).toBe(false);
    expect(piVersionUsesAgentSettled("pi 0.80.4")).toBe(true);
    expect(piVersionUsesAgentSettled("0.81.1")).toBe(true);
    expect(piVersionUsesAgentSettled("unknown")).toBeNull();
  });

  it("waits for agent_settled before completing a YA turn", () => {
    const mapEvent = eventMapper("agent_settled");

    expect(
      mapEvent({
        type: "turn_end",
        message: {
          usage: {
            input: 11,
            output: 7,
            cacheRead: 5,
            cacheWrite: 3,
            cost: { total: 0.012 },
          },
        },
      }),
    ).toEqual([]);

    expect(
      mapEvent({
        type: "agent_end",
        messages: [],
        willRetry: false,
      }),
    ).toEqual([]);

    expect(mapEvent({ type: "agent_settled" })).toEqual([
      {
        type: "result",
        session_id: "pi-session",
        usage: {
          input_tokens: 11,
          output_tokens: 7,
          cache_read_input_tokens: 5,
          cache_creation_input_tokens: 3,
        },
        total_cost_usd: 0.012,
      },
    ]);
  });

  it("reports every model request of the run on its result, not the last", () => {
    const mapEvent = eventMapper("agent_settled");

    // A tool round makes a second request; both are charged.
    mapEvent({
      type: "turn_end",
      message: {
        usage: { input: 11, output: 7, cacheRead: 5, cacheWrite: 3 },
      },
    });
    mapEvent({
      type: "turn_end",
      message: {
        usage: {
          input: 2,
          output: 4,
          cacheRead: 19,
          cacheWrite: 0,
          cost: { total: 0.004 },
        },
      },
    });

    expect(mapEvent({ type: "agent_settled" })).toEqual([
      {
        type: "result",
        session_id: "pi-session",
        usage: {
          input_tokens: 13,
          output_tokens: 11,
          cache_read_input_tokens: 24,
          cache_creation_input_tokens: 3,
        },
        total_cost_usd: 0.004,
      },
    ]);
    // The next run starts from nothing.
    expect(mapEvent({ type: "agent_settled" })).toEqual([
      { type: "result", session_id: "pi-session" },
    ]);
  });

  it("keeps agent_end as the legacy pre-0.80.4 boundary", () => {
    const mapEvent = eventMapper("agent_end", "legacy-pi-session");

    expect(mapEvent({ type: "agent_settled" })).toEqual([]);
    expect(mapEvent({ type: "agent_end", willRetry: false })).toEqual([
      {
        type: "result",
        session_id: "legacy-pi-session",
      },
    ]);
  });
});

// Captured from pi 0.85.1 driving vLLM 0.29 with reasoning_effort "high": the
// failure arrives as an assistant message_end, not as an event of its own, and
// the server names the whole set it does accept.
const VLLM_REFUSAL =
  '400: {"message":"Unexpected reasoning effort high. Supported types are ' +
  'xhigh (default), medium, and low.","type":"BadRequestError",' +
  '"param":null,"code":400}';

describe("thinking level a rejected pi turn retries at", () => {
  it("takes the highest accepted level at or below the one refused", () => {
    expect(loweredEffortForRejection(VLLM_REFUSAL, "high")).toBe("medium");
    expect(loweredEffortForRejection(VLLM_REFUSAL, "max")).toBe("xhigh");
  });

  it("steps down one level when the server only says the level is wrong", () => {
    expect(
      loweredEffortForRejection("unsupported reasoning_effort", "high"),
    ).toBe("medium");
    // Nothing below the lowest level, so there is no retry to make.
    expect(
      loweredEffortForRejection("unsupported reasoning_effort", "low"),
    ).toBeUndefined();
  });

  it("leaves an unrelated failure alone", () => {
    expect(
      loweredEffortForRejection("context length exceeded", "high"),
    ).toBeUndefined();
    // A level the server does accept is not a reason to lower anything.
    expect(loweredEffortForRejection(VLLM_REFUSAL, "medium")).toBeUndefined();
    expect(loweredEffortForRejection(VLLM_REFUSAL, undefined)).toBeUndefined();
  });
});

/**
 * A stand-in `pi --mode rpc` child: it answers commands the way pi 0.85.1 does
 * and refuses the first prompt over its thinking level, so the provider's
 * retry sequence can be read back from what it wrote to stdin.
 */
function refusingPiProcess(options: {
  extensionLoaded: boolean;
  commandFails?: boolean;
  refusal?: string;
  /** `get_session_stats` contextUsage; absent answers without data. */
  contextUsage?: object;
  /** Answer `set_thinking_level` with this failure. */
  levelError?: string;
  /** Extra `get_commands` entries. */
  commands?: object[];
  /** Answer every prompt instead of refusing the first. */
  accept?: boolean;
}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
  });
  const commands: string[] = [];
  const send = (line: object) => stdout.write(`${JSON.stringify(line)}\n`);
  let prompts = 0;
  attachJsonlLineReader(stdin, (line) => {
    const command = JSON.parse(line) as {
      type: string;
      id?: string;
      message?: string;
      level?: string;
    };
    const reply = (data?: object) =>
      send({
        type: "response",
        id: command.id,
        command: command.type,
        success: true,
        ...(data ? { data } : {}),
      });
    if (command.type === "prompt" && command.message?.startsWith("/")) {
      commands.push(`command ${command.message.split(" ")[0]}`);
      if (options.commandFails) {
        send({
          type: "extension_error",
          extensionPath: `command:${PI_EFFORT_RETRY_COMMAND}`,
          event: "command",
          error:
            "Yep Anywhere effort retry: the session does not end in a failed reply",
        });
      }
      reply();
      return;
    }
    if (command.type === "prompt") {
      commands.push(`prompt ${command.message}`);
      prompts += 1;
      if (prompts === 1 && !options.accept) {
        send({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: options.refusal ?? VLLM_REFUSAL,
            content: [],
          },
        });
      } else {
        send({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "pong" },
        });
        send({ type: "message_end", message: { role: "assistant" } });
      }
      send({ type: "agent_settled" });
      return;
    }
    commands.push(
      command.level ? `${command.type} ${command.level}` : command.type,
    );
    if (command.type === "get_commands") {
      reply({
        commands: [
          ...(options.extensionLoaded
            ? [
                { name: PI_EFFORT_RETRY_COMMAND, source: "extension" },
                { name: PI_USER_TURN_COMMAND, source: "extension" },
              ]
            : []),
          ...(options.commands ?? []),
        ],
      });
      return;
    }
    if (command.type === "set_thinking_level" && options.levelError) {
      send({
        type: "response",
        id: command.id,
        command: command.type,
        success: false,
        error: options.levelError,
      });
      return;
    }
    if (command.type === "get_session_stats" && options.contextUsage) {
      reply({ contextUsage: options.contextUsage });
      return;
    }
    reply();
  });
  return { proc, commands };
}

async function runRefusedTurn(
  pi: ReturnType<typeof refusingPiProcess>,
  options: Partial<StartSessionOptions> = { effort: "high" },
  thinking?: string | PiThinkingState,
  connectedClient?: PiRpcClient,
): Promise<SDKMessage[]> {
  const proc = pi.proc as unknown as ChildProcess;
  const client = connectedClient ?? new PiRpcClient(proc);
  const queue = new MessageQueue();
  queue.push({ text: "ping" });
  const abort = new AbortController();
  const run = runPiSession({
    client,
    proc,
    sessionId: "pi-session",
    queue,
    signal: abort.signal,
    options: { cwd: "/tmp", ...options },
    runtime: {
      turnActive: false,
      effortRetryActive: false,
      lastRawProviderEventAt: null,
      lastRawProviderEventSource: null,
    },
    terminalEvent: "agent_settled",
    thinking:
      typeof thinking === "object"
        ? thinking
        : createPiThinkingState(options, thinking),
  });
  const yielded: SDKMessage[] = [];
  for await (const message of run) {
    yielded.push(message);
    if (message.type === "result") break;
  }
  abort.abort();
  return yielded;
}

function textOf(message: SDKMessage | undefined): string {
  const content = message?.message?.content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content.map((block) => block.text ?? "").join("");
}

/** What a turn showed once streaming snapshots are set aside. */
function committed(messages: SDKMessage[]): SDKMessage[] {
  return messages.filter((message) => message._isStreaming !== true);
}

describe("PiProvider turn refused over its thinking level", () => {
  it("sets the refused turn aside before lowering the level and resending", async () => {
    const pi = refusingPiProcess({ extensionLoaded: true });
    const yielded = await runRefusedTurn(pi);
    expect(pi.commands).toEqual([
      "get_commands",
      "prompt ping",
      `command /${PI_EFFORT_RETRY_COMMAND}`,
      "set_thinking_level medium",
      "get_state",
      "prompt ping",
      "get_session_stats",
    ]);
    const shown = committed(yielded);
    expect(shown.map((message) => message.type)).toEqual([
      "system",
      "user",
      "assistant",
      "assistant",
      "result",
    ]);
    expect(textOf(shown[2])).toContain("retried at **medium**");
    expect(isUnsavedPiEffortRetryNotice(String(shown[2]?.uuid))).toBe(false);
    expect(textOf(shown[3])).toBe("pong");
    expect(yielded.at(-1)).not.toHaveProperty("error");
  });

  it("ends the turn with the refusal when pi did not load YA's extension", async () => {
    const pi = refusingPiProcess({ extensionLoaded: false });
    const yielded = await runRefusedTurn(pi);
    // The command would otherwise have reached the model as a prompt.
    expect(pi.commands).toEqual([
      "get_commands",
      "prompt ping",
      "set_thinking_level medium",
      "get_state",
      "get_session_stats",
    ]);
    const notice = yielded.at(-2);
    expect(textOf(notice)).toContain("Later turns ask for **medium**");
    // The session file has no record of it, so readers must keep this row.
    expect(isUnsavedPiEffortRetryNotice(String(notice?.uuid))).toBe(true);
    expect(yielded.at(-1)).toMatchObject({
      type: "result",
      error: VLLM_REFUSAL,
    });
  });

  it("does not resend a prompt the extension could not set aside", async () => {
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
    const pi = refusingPiProcess({ extensionLoaded: true, commandFails: true });
    const yielded = await runRefusedTurn(pi);
    expect(warn).toHaveBeenCalledWith(
      { event: expect.objectContaining({ type: "extension_error" }) },
      "pi RPC: extension error",
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        failures: [expect.stringContaining("failed reply")],
      }),
      "pi: refused turn could not be set aside; not resending it",
    );
    expect(pi.commands).toEqual([
      "get_commands",
      "prompt ping",
      `command /${PI_EFFORT_RETRY_COMMAND}`,
      "set_thinking_level medium",
      "get_state",
      "get_session_stats",
    ]);
    expect(yielded.at(-1)).toMatchObject({
      type: "result",
      error: VLLM_REFUSAL,
    });
  });
});

/**
 * A stand-in pi 1.x child whose extension consumes the user's prompt: it
 * answers `disposition: "handled"`, and when `startsRun` is set the command
 * then starts its own run, as an extension calling `pi.sendMessage()` would.
 */
function handlingPiProcess(options: { startsRun: boolean }) {
  const pi = refusingPiProcess({ extensionLoaded: true });
  const stdin = new PassThrough();
  const send = (line: object) =>
    pi.proc.stdout.write(`${JSON.stringify(line)}\n`);
  const commands: string[] = [];
  attachJsonlLineReader(stdin, (line) => {
    const command = JSON.parse(line) as { type: string; id?: string };
    commands.push(command.type);
    const reply = (data: object) =>
      send({
        type: "response",
        id: command.id,
        command: command.type,
        success: true,
        data,
      });
    if (command.type === "prompt") {
      if (options.startsRun) send({ type: "agent_start" });
      reply({ disposition: "handled" });
      if (options.startsRun) {
        send({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "from command" },
        });
        send({ type: "message_end", message: { role: "assistant" } });
        send({ type: "agent_settled" });
      }
      return;
    }
    if (command.type === "get_state") {
      reply({ sessionId: "pi-session", isStreaming: false });
    } else reply({});
  });
  return { proc: Object.assign(pi.proc, { stdin }), commands };
}

describe("PiProvider prompt consumed by an extension command", () => {
  async function runHandledTurn(startsRun: boolean) {
    const pi = handlingPiProcess({ startsRun });
    const yielded = await runRefusedTurn(pi);
    return { pi, yielded };
  }

  it("ends the turn when the handled prompt starts no run", async () => {
    const { pi, yielded } = await runHandledTurn(false);
    expect(pi.commands).toEqual(["get_commands", "prompt", "get_state"]);
    expect(yielded.map((message) => message.type)).toEqual([
      "system",
      "user",
      "result",
    ]);
    expect(yielded.at(-1)).not.toHaveProperty("error");
  });

  it("waits for the run a handled command starts", async () => {
    const { pi, yielded } = await runHandledTurn(true);
    expect(pi.commands).toEqual([
      "get_commands",
      "prompt",
      "get_session_stats",
    ]);
    expect(yielded.map((message) => message.type)).toEqual([
      "system",
      "user",
      "assistant",
      "assistant",
      "result",
    ]);
    expect(yielded[2]).toMatchObject({ _isStreaming: true });
    expect(textOf(yielded[3])).toBe("from command");
    expect(yielded[3]).not.toHaveProperty("_isStreaming");
  });
});

describe("PiProvider turn failure reporting", () => {
  it("carries pi's error message into the turn result", () => {
    const mapEvent = eventMapper("agent_settled");

    expect(
      mapEvent({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "400: nope",
        },
      }),
    ).toEqual([]);
    expect(mapEvent({ type: "agent_settled" })).toEqual([
      expect.objectContaining({ type: "result", error: "400: nope" }),
    ]);
    // The next turn starts clean rather than reporting the last one's failure.
    expect(mapEvent({ type: "agent_settled" })).toEqual([
      expect.not.objectContaining({ error: expect.anything() }),
    ]);
  });
});

describe("PiProvider model list", () => {
  it("labels its fallback and bypasses the cache on force", async () => {
    const provider = new PiProvider();
    const internals = provider as unknown as {
      cachedModels: { at: number; models: Array<{ id: string }> } | null;
      findPiLaunchTarget: () => Promise<null>;
    };
    internals.findPiLaunchTarget = async () => null;
    internals.cachedModels = { at: Date.now(), models: [{ id: "cached" }] };

    expect((await provider.getAvailableModels())[0]?.id).toBe("cached");
    expect(
      (await provider.getAvailableModels({ forceRefresh: true }))[0]?.id,
    ).toBe("default");
    expect(provider.getModelCatalogStatus()).toMatchObject({
      source: "fallback",
      error: "pi is not installed",
    });
  });
});

const EDIT_PATCH = "--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-one\n+two";
const EDIT_CALL = {
  type: "toolCall",
  id: "edit-1",
  name: "edit",
  arguments: { path: "src/a.ts", edits: [{ oldText: "one", newText: "two" }] },
};
const EDIT_RESULT = {
  content: [{ type: "text", text: "Successfully replaced 1 block(s)." }],
  details: { patch: EDIT_PATCH },
};
const ASSISTANT_CONTENT = [
  { type: "thinking", thinking: "Looking" },
  { type: "text", text: "Editing a.ts" },
  EDIT_CALL,
];

function messageUpdate(event: Record<string, unknown>): PiEvent {
  return { type: "message_update", assistantMessageEvent: event };
}

/** The live messages pi 1.x produces for one thinking + text + edit step. */
function liveEditStep(): SDKMessage[] {
  const completedAt = Date.parse("2026-12-18T00:00:02.000Z");
  const mapEvent = eventMapper(
    "agent_settled",
    "pi-session",
    () => completedAt,
  );
  return [
    { type: "message_start", message: { role: "assistant" } },
    messageUpdate({ type: "thinking_start", contentIndex: 0 }),
    messageUpdate({ type: "thinking_delta", contentIndex: 0, delta: "Look" }),
    messageUpdate({ type: "thinking_delta", contentIndex: 0, delta: "ing" }),
    messageUpdate({
      type: "thinking_end",
      contentIndex: 0,
      content: "Looking",
    }),
    messageUpdate({ type: "text_start", contentIndex: 1 }),
    messageUpdate({
      type: "text_delta",
      contentIndex: 1,
      delta: "Editing a.ts",
    }),
    messageUpdate({ type: "toolcall_start", contentIndex: 2, id: "edit-1" }),
    {
      type: "message_end",
      message: {
        role: "assistant",
        // Pi stamps message.timestamp at message_start (often >10s before
        // message_end), whereas the JSONL entry timestamp is written at
        // message_end. Commit timestamps must track completion time.
        timestamp: completedAt - 18_000,
        content: ASSISTANT_CONTENT,
      },
    },
    {
      type: "tool_execution_start",
      toolCallId: "edit-1",
      toolName: "edit",
      args: EDIT_CALL.arguments,
    },
    {
      type: "tool_execution_end",
      toolCallId: "edit-1",
      toolName: "edit",
      result: EDIT_RESULT,
      isError: false,
    },
  ].flatMap((event) => mapEvent(event));
}

/** The same step as PiSessionReader reads it back from pi's session file. */
async function durableEditStep(): Promise<SDKMessage[]> {
  const root = await mkdtemp(join(tmpdir(), "ya-pi-live-shape-"));
  try {
    const sessionsDir = join(root, "sessions");
    const projectPath = join(root, "project");
    await mkdir(join(sessionsDir, "--fixture--"), { recursive: true });
    await mkdir(projectPath);
    const lines = [
      {
        type: "session",
        version: 3,
        id: "live-shape",
        cwd: projectPath,
        timestamp: "2026-12-18T00:00:00.000Z",
      },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-18T00:00:01.000Z",
        message: { role: "user", content: "edit it" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-18T00:00:02.000Z",
        message: { role: "assistant", content: ASSISTANT_CONTENT },
      },
      {
        type: "message",
        id: "r1",
        parentId: "a1",
        timestamp: "2026-12-18T00:00:03.000Z",
        message: {
          role: "toolResult",
          toolCallId: "edit-1",
          toolName: "edit",
          ...EDIT_RESULT,
          isError: false,
        },
      },
    ];
    await writeFile(
      join(sessionsDir, "--fixture--", "2026-12-18_live-shape.jsonl"),
      `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
    );
    const reader = new PiSessionReader({ sessionsDir, projectPath });
    const loaded = await reader.getSession(
      "live-shape",
      "pi-project" as UrlProjectId,
    );
    return transcriptMessages(loaded, "pi") as unknown as SDKMessage[];
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("pi live message shape", () => {
  it("streams one combined snapshot and commits it under the same uuid", () => {
    const live = liveEditStep();
    const snapshots = live.filter((message) => message._isStreaming);
    expect(snapshots.map((message) => message.message?.content)).toEqual([
      [{ type: "thinking", thinking: "Look" }],
      [{ type: "thinking", thinking: "Looking" }],
      [
        { type: "thinking", thinking: "Looking" },
        { type: "text", text: "Editing a.ts" },
      ],
    ]);
    const uuid = snapshots[0]?.uuid;
    expect(uuid).toMatch(/^pi-/);
    expect(snapshots.every((message) => message.uuid === uuid)).toBe(true);

    const [commit, ...rest] = live.filter((message) => !message._isStreaming);
    expect(commit).toMatchObject({
      type: "assistant",
      uuid,
      timestamp: "2026-12-18T00:00:02.000Z",
      toolUse: { id: "edit-1", name: "Edit" },
    });
    // tool_execution_start repeats nothing the commit already showed; the
    // result re-emits the commit with the patch the Edit diff needs.
    const [reemitted, result] = rest;
    expect(rest).toHaveLength(2);
    expect(reemitted).toMatchObject({
      uuid,
      timestamp: commit?.timestamp,
      message: {
        content: [
          { type: "thinking" },
          { type: "text" },
          { type: "tool_use", input: { _rawPatch: EDIT_PATCH } },
        ],
      },
    });
    expect(result).toMatchObject({
      type: "user",
      uuid: "pi-tool-result-edit-1",
    });
    expect(result).not.toHaveProperty("_isStreaming");
  });

  it("commits what PiSessionReader stores for the same step", async () => {
    const live = liveEditStep().filter((message) => !message._isStreaming);
    const durable = await durableEditStep();
    const liveAssistant = live.filter((m) => m.type === "assistant").at(-1);
    const durableAssistant = durable.find((m) => m.type === "assistant");
    expect(liveAssistant?.message?.content).toEqual(
      durableAssistant?.message?.content,
    );
    expect(liveAssistant?.toolUse).toEqual(durableAssistant?.toolUse);
    const liveResult = live.find((m) => m.type === "user");
    const durableResult = durable.filter((m) => m.type === "user").at(-1);
    expect(liveResult?.toolUseResult).toEqual(durableResult?.toolUseResult);
    expect(liveResult?.message?.content).toEqual(
      durableResult?.message?.content,
    );
  });

  it("commits streamed blocks when message_end carries no content", () => {
    const mapEvent = eventMapper("agent_settled");
    mapEvent(messageUpdate({ type: "thinking_delta", delta: "hm" }));
    const [snapshot] = mapEvent(
      messageUpdate({ type: "text_delta", delta: "hi" }),
    );
    expect(
      mapEvent({ type: "message_end", message: { role: "assistant" } }),
    ).toEqual([
      expect.objectContaining({
        uuid: snapshot?.uuid,
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hm" },
            { type: "text", text: "hi" },
          ],
        },
      }),
    ]);
    // An error reply with no content commits nothing.
    expect(
      mapEvent({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", content: [] },
      }),
    ).toEqual([]);
  });

  it("keys every live tool message and streams Bash output as a replaceable result", () => {
    const mapEvent = eventMapper("agent_settled");
    const [use] = mapEvent({
      type: "tool_execution_start",
      toolCallId: "bash-1",
      toolName: "bash",
      args: { command: "ls" },
    });
    const [partial] = mapEvent({
      type: "tool_execution_update",
      toolCallId: "bash-1",
      toolName: "bash",
      partialResult: { content: [{ type: "text", text: "a\n" }] },
    });
    const [final] = mapEvent({
      type: "tool_execution_end",
      toolCallId: "bash-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "a\nb\n" }] },
      isError: false,
    });
    expect(use).toMatchObject({
      type: "assistant",
      uuid: "pi-tool-bash-1",
      message: {
        content: [{ type: "tool_use", id: "bash-1", input: { command: "ls" } }],
      },
    });
    expect(partial).toEqual({
      type: "user",
      session_id: "pi-session",
      uuid: "pi-tool-result-bash-1",
      _isStreaming: true,
      toolUseResult: {
        stdout: "a\n",
        stderr: "",
        interrupted: false,
        isImage: false,
      },
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "bash-1",
            content: "a\n",
            is_error: false,
          },
        ],
      },
    });
    expect(final).toMatchObject({
      uuid: "pi-tool-result-bash-1",
      toolUseResult: { stdout: "a\nb\n" },
    });
    expect(final).not.toHaveProperty("_isStreaming");
    // The preview travels as a result; the call's input stays as pi wrote it.
    expect(JSON.stringify(use)).not.toContain("_previewResult");
  });
});

function piSubscriptionProcess() {
  let listener: ((event: ProcessEvent) => Promise<void> | void) | null = null;
  const process = {
    id: "proc-pi",
    sessionId: "pi-session",
    state: { type: "in-turn" },
    permissionMode: "default",
    modeVersion: 1,
    provider: "pi",
    subscribe: vi.fn((fn: typeof listener) => {
      listener = fn;
      return () => {
        listener = null;
      };
    }),
    getMessageHistory: vi.fn(() => []),
    getReplaySeq: vi.fn(() => undefined),
    getReplayCursor: vi.fn(() => 0),
    getStreamingContent: vi.fn(() => null),
    accumulateStreamingText: vi.fn(),
    clearStreamingText: vi.fn(),
    hasLiveDeltaSubscribers: vi.fn(() => false),
    registerLiveDeltaSubscriber: vi.fn(() => vi.fn()),
    hasViewers: vi.fn(() => false),
    registerViewer: vi.fn(() => vi.fn()),
    getDeferredQueueSummary: vi.fn(() => []),
    getLivenessSnapshot: vi.fn(() => null),
    getProviderRuntimeStatus: vi.fn(() => null),
  } as unknown as Process;
  return {
    process,
    deliver: async (messages: SDKMessage[]) => {
      for (const message of messages) {
        await listener?.({ type: "message", message } as ProcessEvent);
      }
    },
  };
}

const NO_AUGMENT: StreamAugmenter = {
  processMessage: async () => {},
  processFinalizedMessage: async () => null,
  processStreamingMessage: async () => {},
  processTextChunk: async () => {},
  flush: async () => {},
  reset: () => {},
  getCurrentMessageId: () => null,
  processCatchUp: async () => {},
};

async function deliveredTo(
  options: { wantsLiveDeltas?: boolean; wantsLiveToolOutput?: boolean },
  messages: SDKMessage[],
): Promise<SDKMessage[]> {
  const { process, deliver } = piSubscriptionProcess();
  const sent: SDKMessage[] = [];
  const subscription = createSessionSubscription(
    process,
    (type, data) => {
      if (type === "message") sent.push(data as SDKMessage);
    },
    { ...options, createAugmenter: async () => NO_AUGMENT },
  );
  try {
    await deliver(messages);
  } finally {
    subscription.cleanup();
  }
  return sent;
}

describe("pi live messages with streaming off", () => {
  function liveTurn(): SDKMessage[] {
    const mapEvent = eventMapper("agent_settled");
    return [
      { type: "message_start", message: { role: "assistant" } },
      messageUpdate({ type: "text_delta", contentIndex: 0, delta: "Run" }),
      messageUpdate({ type: "text_delta", contentIndex: 0, delta: "ning" }),
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Running" },
            {
              type: "toolCall",
              id: "bash-1",
              name: "bash",
              arguments: { command: "ls" },
            },
          ],
        },
      },
      {
        type: "tool_execution_start",
        toolCallId: "bash-1",
        toolName: "bash",
        args: { command: "ls" },
      },
      {
        type: "tool_execution_update",
        toolCallId: "bash-1",
        toolName: "bash",
        partialResult: { content: [{ type: "text", text: "a\n" }] },
      },
      {
        type: "tool_execution_end",
        toolCallId: "bash-1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "a\n" }] },
        isError: false,
      },
    ].flatMap((event) => mapEvent(event));
  }

  it("withholds deltas and tool previews but delivers the commits", async () => {
    const sent = await deliveredTo({ wantsLiveDeltas: false }, liveTurn());
    expect(sent.some((message) => message._isStreaming)).toBe(false);
    // A committed message is sent raw and again once enriched.
    const shown = new Set(
      sent.map(
        (message) => `${message.type}:${textOf(message) || message.uuid}`,
      ),
    );
    expect([...shown]).toEqual([
      "assistant:Running",
      "user:pi-tool-result-bash-1",
    ]);
  });

  it("withholds only tool previews from a viewer that declines them", async () => {
    const sent = await deliveredTo({ wantsLiveToolOutput: false }, liveTurn());
    expect(
      sent.filter((message) => message._isStreaming).map((m) => m.type),
    ).toEqual(["assistant", "assistant"]);
    expect(
      sent.filter(
        (message) =>
          message.uuid === "pi-tool-result-bash-1" && message._isStreaming,
      ),
    ).toEqual([]);
  });
});

/** Pi's vLLM refusal of its own default level, for a model like Qwen4. */
const QWEN4_REFUSAL =
  '400: {"error":{"message":"unsupported reasoning_effort value: ' +
  "'medium', expected one of ('xhigh', 'high', 'low', 'off')\"," +
  '"type":"BadRequestError","param":null,"code":400}}';

describe("pi thinking level YA did not choose", () => {
  it("retries a refusal of pi's default level lower", async () => {
    const pi = refusingPiProcess({
      extensionLoaded: true,
      refusal: QWEN4_REFUSAL,
    });
    const yielded = await runRefusedTurn(pi, {}, "medium");
    expect(pi.commands).toEqual([
      "get_commands",
      "prompt ping",
      `command /${PI_EFFORT_RETRY_COMMAND}`,
      "set_thinking_level low",
      "get_state",
      "prompt ping",
      "get_session_stats",
    ]);
    expect(textOf(committed(yielded)[2])).toContain("retried at **low**");
    expect(yielded.at(-1)).not.toHaveProperty("error");
  });

  it("leaves a refusal alone when thinking is off", async () => {
    const pi = refusingPiProcess({
      extensionLoaded: true,
      refusal: QWEN4_REFUSAL,
    });
    const yielded = await runRefusedTurn(
      pi,
      { thinking: { type: "disabled" }, effort: "high" },
      "off",
    );
    expect(pi.commands).toEqual([
      "get_commands",
      "prompt ping",
      "get_session_stats",
    ]);
    expect(yielded.at(-1)).toMatchObject({ error: QWEN4_REFUSAL });
  });

  it.skipIf(process.platform === "win32")(
    "turns pi's thinking off at launch when thinking is disabled",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "ya-pi-thinking-off-"));
      const log = join(root, "rpc.jsonl");
      const cli = join(root, "pi");
      await writeFile(
        cli,
        `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) { console.log("1.10.0"); process.exit(0); }
const send = (x) => console.log(JSON.stringify(x));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const q = JSON.parse(line);
  appendFileSync(${JSON.stringify(log)}, line + "\\n");
  const data = q.type === "get_state"
    ? { sessionId: "pi-thinking-off", isStreaming: false, thinkingLevel: "medium" }
    : undefined;
  send({ type: "response", id: q.id, command: q.type, success: true, data });
});
`,
        { mode: 0o755 },
      );
      delete process.env.PI_EXECUTABLE;
      delete process.env.PI_PATH;
      const session = await new PiProvider({ piPath: cli }).startSession({
        cwd: root,
        thinking: { type: "disabled" },
      } as StartSessionOptions);
      try {
        await vi.waitFor(
          async () => {
            const sent = (await readFile(log, "utf8").catch(() => ""))
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line) as { type: string });
            expect(sent).toContainEqual(
              expect.objectContaining({
                type: "set_thinking_level",
                level: "off",
              }),
            );
          },
          { timeout: 5000 },
        );
      } finally {
        await session.abort();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("pi model catalog metadata", () => {
  it("keeps window, input and the thinking levels each model accepts", () => {
    const models = mapPiModels([
      {
        provider: "openai",
        id: "gpt",
        name: "GPT",
        reasoning: true,
        thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
        input: ["text", "image"],
        contextWindow: 272_000,
        maxTokens: 128_000,
      },
      {
        provider: "vllm",
        id: "qwen",
        reasoning: true,
        thinkingLevelMap: { medium: null, max: null },
        contextWindow: Number.POSITIVE_INFINITY,
      },
      { provider: "local", id: "plain", reasoning: false, input: ["text"] },
      { provider: "img", id: "draw", type: "image", reasoning: false },
    ]);
    expect(models).toEqual([
      {
        id: "openai/gpt",
        name: "GPT",
        contextWindow: 272_000,
        maxOutputTokens: 128_000,
        inputModalities: ["text", "image"],
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh"],
      },
      {
        id: "vllm/qwen",
        name: "vllm/qwen",
        supportsEffort: true,
        supportedEffortLevels: ["low", "high"],
      },
      {
        id: "local/plain",
        name: "local/plain",
        inputModalities: ["text"],
        supportsEffort: false,
        supportedEffortLevels: [],
      },
    ]);
  });
});

describe("pi live session controls", () => {
  function live(options: Parameters<typeof refusingPiProcess>[0]) {
    const pi = refusingPiProcess(options);
    return {
      pi,
      client: new PiRpcClient(pi.proc as unknown as ChildProcess),
      thinking: createPiThinkingState({}, "medium"),
    };
  }

  it("retries a refused turn from the effort set live, not the launch one", async () => {
    const { pi, client, thinking } = live({ extensionLoaded: false });
    await setPiEffort(client, thinking, "max");
    const yielded = await runRefusedTurn(pi, {}, thinking, client);
    // At launch's medium vLLM would accept the turn; the live max it refuses.
    expect(pi.commands).toEqual([
      "set_thinking_level max",
      "get_state",
      "get_commands",
      "prompt ping",
      "set_thinking_level xhigh",
      "get_state",
      "get_session_stats",
    ]);
    expect(yielded.at(-1)).toMatchObject({ error: VLLM_REFUSAL });
    expect(thinking).toMatchObject({ effort: "xhigh", level: "xhigh" });
  });

  it("returns to pi's own level when YA clears its effort", async () => {
    const { pi, client, thinking } = live({ extensionLoaded: false });
    await setPiEffort(client, thinking, "high");
    await setPiEffort(client, thinking, undefined);
    expect(pi.commands).toEqual([
      "set_thinking_level high",
      "get_state",
      "set_thinking_level medium",
      "get_state",
    ]);
    expect(thinking).toMatchObject({ effort: undefined, level: "medium" });
  });

  it("propagates a rejected level and keeps the level that was in force", async () => {
    const { client, thinking } = live({
      extensionLoaded: false,
      levelError: "Model does not support max",
    });
    await expect(setPiEffort(client, thinking, "max")).rejects.toThrow(
      "Model does not support max",
    );
    expect(thinking).toMatchObject({ effort: undefined, level: "medium" });
  });

  it("turns thinking off and back on at the effort chosen meanwhile", async () => {
    const { pi, client, thinking } = live({ extensionLoaded: false });
    await setPiEffort(client, thinking, "high");
    await setPiMaxThinkingTokens(client, thinking, null);
    expect(thinking).toMatchObject({ effort: undefined, level: "off" });
    // An effort picked while thinking is off waits for thinking to return.
    await setPiEffort(client, thinking, "low");
    await setPiMaxThinkingTokens(client, thinking, 1);
    expect(pi.commands).toEqual([
      "set_thinking_level high",
      "get_state",
      "set_thinking_level off",
      "get_state",
      "set_thinking_level low",
      "get_state",
    ]);
    expect(thinking).toMatchObject({ effort: "low", level: "low" });
  });

  it("enables thinking when pi started at native off", async () => {
    const { pi, client } = live({ extensionLoaded: false });
    const thinking = createPiThinkingState({}, "off");
    await setPiMaxThinkingTokens(client, thinking, 1);
    expect(pi.commands).toEqual(["set_thinking_level medium", "get_state"]);
    expect(thinking).toMatchObject({ effort: undefined, level: "medium" });
  });

  it("lists pi's commands without YA's own extension commands while preserving user templates", async () => {
    const { client } = live({
      extensionLoaded: true,
      commands: [
        { name: PI_USER_TURN_COMMAND, source: "extension" },
        {
          name: "fix-tests",
          description: "Fix failing tests",
          source: "prompt",
        },
        { name: "skill:review", source: "skill" },
        { name: "yep-anywhere-notes", source: "prompt" },
      ],
    });
    expect(await piSlashCommands(client)).toEqual([
      expect.objectContaining({ name: "compact" }),
      {
        name: "fix-tests",
        description: "Fix failing tests",
        invocation: { kind: "native", prefix: "/" },
        providerDetails: { pi: { source: "prompt" } },
      },
      {
        name: "skill:review",
        description: "",
        invocation: { kind: "skill", prefix: "/" },
        providerDetails: { pi: { source: "skill" } },
      },
      {
        name: "yep-anywhere-notes",
        description: "",
        invocation: { kind: "native", prefix: "/" },
        providerDetails: { pi: { source: "prompt" } },
      },
    ]);
  });

  it("reports pi's context reading and window when a turn settles", async () => {
    const { pi, client, thinking } = live({
      extensionLoaded: false,
      accept: true,
      contextUsage: { tokens: 12_345, contextWindow: 100_000, percent: 12 },
    });
    thinking.model = "owned/m1";
    const yielded = await runRefusedTurn(pi, {}, thinking, client);
    expect(yielded.slice(-2)).toEqual([
      expect.objectContaining({
        type: "system",
        subtype: "token_usage",
        usage: { input_tokens: 12_345 },
        model_context_window: 100_000,
      }),
      expect.objectContaining({
        type: "result",
        modelUsage: { "owned/m1": { contextWindow: 100_000 } },
      }),
    ]);
  });
});

describe.skipIf(process.platform === "win32")("pi launch context", () => {
  it("passes literal launch instructions to the extension without clobbering APPEND_SYSTEM.md and strips ambient credentials", async () => {
    const root = await mkdtemp(join(tmpdir(), "ya-pi-launch-context-"));
    const log = join(root, "launch.jsonl");
    const cli = join(root, "pi");
    const agentDir = join(root, "agent");
    await mkdir(agentDir);
    await writeFile(join(agentDir, "APPEND_SYSTEM.md"), "OPERATOR_APPEND\n");
    await writeFile(
      cli,
      `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) {
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ versionProbeEnv: { AGENT_YA_V0_AUTHORIZATION: process.env.AGENT_YA_V0_AUTHORIZATION, AGENT_YA_API_TOKEN: process.env.AGENT_YA_API_TOKEN, AGENT_SERVER_TOKEN: process.env.AGENT_SERVER_TOKEN } }) + "\\n");
  console.log("1.10.0");
  process.exit(0);
}
const record = (x) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(x) + "\\n");
const env = {};
for (const name of ["AGENT_YA_V0_AUTHORIZATION", "AGENT_YA_V0_URL", "AGENT_YA_API_TOKEN", "AGENT_LAUNCHER", "AGENT_SERVER_TOKEN", "YEP_PI_LAUNCH_INSTRUCTIONS", "PATH"])
  env[name] = process.env[name];
record({ argv: process.argv.slice(2), env });
const send = (x) => console.log(JSON.stringify(x));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const q = JSON.parse(line);
  if (q.type === "prompt") record({ prompt: q.message });
  const data = q.type === "get_state" ? { sessionId: "pi-launch", isStreaming: false } : undefined;
  send({ type: "response", id: q.id, command: q.type, success: true, data });
  if (q.type === "prompt") send({ type: "agent_settled" });
});
`,
      { mode: 0o755 },
    );
    vi.stubEnv("AGENT_YA_V0_AUTHORIZATION", "AMBIENT_PARENT_GRANT");
    vi.stubEnv("AGENT_YA_V0_URL", "http://ambient-parent");
    vi.stubEnv("AGENT_YA_API_TOKEN", "AMBIENT_LEGACY_TOKEN");
    vi.stubEnv("AGENT_SERVER_TOKEN", "AMBIENT_OPERATOR_TOKEN");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    delete process.env.PI_EXECUTABLE;
    delete process.env.PI_PATH;
    const provider = new PiProvider({ piPath: cli });
    const session = await (
      provider as unknown as {
        startSessionInternal(
          o: StartSessionOptions,
        ): ReturnType<PiProvider["startSession"]>;
      }
    ).startSessionInternal({
      cwd: root,
      globalInstructions: "OPERATOR_GLOBAL",
      agentApiInstructions: "API_BOOTSTRAP",
      machineControlInstructions: "MC_ADVERTISEMENT",
      agentEnvironment: { AGENT_LAUNCHER: "yepanywhere", PATH: "/mc/bin" },
      agentApiEnvironment: { AGENT_YA_V0_AUTHORIZATION: "LAUNCH_GRANT" },
      initialMessage: { text: "CLEAN_USER_TEXT" },
    } as StartSessionOptions);
    try {
      const yielded: SDKMessage[] = [];
      for await (const message of session.iterator) {
        yielded.push(message);
        if (message.type === "result") break;
      }
      const records = (await readFile(log, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      expect(records[0]).toEqual({ versionProbeEnv: {} });
      const argv = records[1].argv as string[];
      expect(argv).not.toContain("--append-system-prompt");
      expect(records[1].env).toEqual({
        AGENT_YA_V0_AUTHORIZATION: "LAUNCH_GRANT",
        AGENT_LAUNCHER: "yepanywhere",
        YEP_PI_LAUNCH_INSTRUCTIONS:
          "OPERATOR_GLOBAL\n\nAPI_BOOTSTRAP\n\nMC_ADVERTISEMENT",
        PATH: "/mc/bin",
      });
      expect(records[2]).toEqual({ prompt: "CLEAN_USER_TEXT" });
      expect(yielded.find((m) => m.type === "user")?.message?.content).toBe(
        "CLEAN_USER_TEXT",
      );
    } finally {
      session.abort();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
});
