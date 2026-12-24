import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PiSessionEntrySchema } from "@yep-anywhere/shared/pi-schema";
import { compileTranscriptProjection } from "@yep-anywhere/shared/transcript/compiler";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { PiProvider } from "../../src/sdk/providers/pi.js";
import type { ContentBlock, SDKMessage } from "../../src/sdk/types.js";
import { createSessionSubscription } from "../../src/subscriptions.js";
import {
  projectionMessages,
  transcriptMessages,
} from "../sessions/provider-session-fixtures.js";
import { nativeFixture } from "./fixture.js";
import { providers } from "./selection.js";

type Fixture = Awaited<ReturnType<typeof nativeFixture>>;
type TranscriptMessage = Pick<SDKMessage, "type" | "uuid"> & {
  _isStreaming?: unknown;
  message?: {
    content?: string | (Omit<ContentBlock, "type"> & { type: string })[];
  };
};

let fixture: Fixture | undefined;
const subscriptions: Array<() => void> = [];
const subscriptionErrors: unknown[] = [];
const isoTimestamp = z.iso.datetime({ offset: true });

async function startPi(options?: Parameters<typeof nativeFixture>[2]) {
  fixture = await nativeFixture("pi", "gentle", options);
  expect(fixture.version).toBe("1.11.0");
  return fixture;
}

afterEach(async (context) => {
  for (const cleanup of subscriptions.splice(0)) cleanup();
  const f = fixture;
  fixture = undefined;
  try {
    await f?.close();
    if (f && context.task.result?.state !== "fail") {
      expect(f.errors).toEqual([]);
      expect(f.diagnostics).toEqual([]);
      expect(f.model.failures).toEqual([]);
      expect(f.events.filter((m) => m.type === "error")).toEqual([]);
      expect(f.events.filter((m) => m.type === "result" && m.error)).toEqual(
        [],
      );
      expect(subscriptionErrors).toEqual([]);
    }
  } finally {
    subscriptionErrors.length = 0;
  }
});

function subscribe(f: Fixture, streaming: boolean) {
  const messages: SDKMessage[] = [];
  const { cleanup } = createSessionSubscription(
    f.proc,
    (type, data) => {
      if (type === "message") messages.push(data as SDKMessage);
    },
    {
      wantsLiveDeltas: streaming,
      wantsLiveToolOutput: streaming,
      onError: (error) => subscriptionErrors.push(error),
    },
  );
  subscriptions.push(cleanup);
  return messages;
}

function blocks(message: TranscriptMessage) {
  const content = message.message?.content;
  return Array.isArray(content) ? content : [];
}

function toolResult(message: TranscriptMessage) {
  return blocks(message).find((block) => block.type === "tool_result");
}

function hasText(message: TranscriptMessage, text: string) {
  return blocks(message).some(
    (block) => block.type === "text" && block.text === text,
  );
}

function hasThinking(message: TranscriptMessage, thinking: string) {
  return blocks(message).some(
    (block) => block.type === "thinking" && block.thinking === thinking,
  );
}

function committed<T extends TranscriptMessage>(messages: readonly T[]) {
  const byId = new Map<string, T>();
  for (const message of messages) {
    if (message._isStreaming === true) continue;
    if (message.type !== "assistant" && !toolResult(message)) continue;
    assert(message.uuid, "Expected a stable commit ID");
    // Subscriptions can send a same-ID enrichment after the raw delivery.
    if (!byId.has(message.uuid)) byId.set(message.uuid, message);
  }
  return [...byId.values()];
}

function expectMessageIdentity(message: { uuid?: string; timestamp?: string }) {
  assert(message.uuid?.trim(), "Expected a non-empty message UUID");
  expect(isoTimestamp.safeParse(message.timestamp).success, message.uuid).toBe(
    true,
  );
}

async function validatedEntries(path: string) {
  const lines = (await readFile(path, "utf8")).split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  expect(lines.length).toBeGreaterThan(1);
  return lines.map((line, index) => {
    const parsed = PiSessionEntrySchema.safeParse(JSON.parse(line));
    assert(
      parsed.success,
      `Pi JSONL line ${index + 1}: ${parsed.error?.message}`,
    );
    return parsed.data;
  });
}

function expectNextInput(f: Fixture, text: string) {
  expect(f.proc.queueMessage({ text }).success).toBe(true);
}

async function stopAndCheckPid(f: Fixture) {
  const pid = f.proc.pid;
  assert(pid, "Expected a real Pi child PID");
  expect(() => process.kill(pid, 0)).not.toThrow();
  await f.stop();
  expect(() => process.kill(pid, 0)).toThrow(
    expect.objectContaining({ code: "ESRCH" }),
  );
}

describe.skipIf(!providers.includes("pi"))("native Pi 1.11.0 torture", () => {
  it("delivers reasoning, text and Bash previews only to the live subscriber", {
    // The four-worker Linux native run took 2.96s with a gated Bash child.
    timeout: 10_000,
  }, async () => {
    const f = await startPi({ launch: { effort: "high" } });
    const request = await f.model.next();
    const quiet = subscribe(f, false);
    const live = subscribe(f, true);
    const streaming = (matches: (message: SDKMessage) => boolean) =>
      f.message((message) => message._isStreaming === true && matches(message));

    // Start Bash before assistant deltas can occupy the snapshot coalescer.
    const [callId] = request.chatTools([
      {
        name: "bash",
        args: {
          command: [
            `node -e 'const watcher = require("node:fs").watch(".", (_, name) => { if (name === "release-bash") watcher.close(); }); console.log("PI_STDOUT_ONE");'`,
            `printf 'PI_STDOUT_TWO\\n'`,
          ].join(" && "),
          timeout: 10,
        },
      },
    ]);
    await streaming((m) => toolResult(m)?.content === "PI_STDOUT_ONE\n");
    await writeFile(join(f.project, "release-bash"), "");
    const continuation = await f.model.next();
    expect(JSON.stringify(continuation.body)).toContain(
      "PI_STDOUT_ONE\\nPI_STDOUT_TWO",
    );
    continuation.chatReasoning("Inspect ");
    await streaming((m) => hasThinking(m, "Inspect "));
    continuation.chatReasoning("the output.");
    await streaming((m) => hasThinking(m, "Inspect the output."));
    continuation.partial("Bash ");
    await streaming((m) => hasText(m, "Bash "));
    continuation.partial("finished");
    await streaming((m) => hasText(m, "Bash finished"));
    continuation.finish(".");
    await f.idle();

    const toolUuid = `pi-tool-result-${callId}`;
    const [beforeTool, result, afterTool] = committed(f.events);
    expect(committed(f.events)).toHaveLength(3);
    assert(beforeTool && result && afterTool);
    expect(blocks(beforeTool)).toEqual([
      expect.objectContaining({ type: "tool_use", id: callId, name: "Bash" }),
    ]);
    expect(result).toMatchObject({ uuid: toolUuid });
    expect(toolResult(result)).toMatchObject({
      tool_use_id: callId,
      content: "PI_STDOUT_ONE\nPI_STDOUT_TWO\n",
      is_error: false,
    });
    expect(hasText(afterTool, "Bash finished.")).toBe(true);
    expect(quiet.filter((m) => m._isStreaming === true)).toEqual([]);
    const transcript = (messages: SDKMessage[]) =>
      committed(messages).map(({ uuid, message }) => ({ uuid, message }));
    expect(transcript(quiet)).toEqual(transcript(f.events));
    expect(transcript(live)).toEqual(transcript(f.events));
    const snapshots = live.filter((m) => m._isStreaming === true);
    for (const thought of ["Inspect ", "Inspect the output."]) {
      expect(snapshots.find((m) => hasThinking(m, thought))?.uuid).toBe(
        afterTool.uuid,
      );
    }
    for (const text of ["Bash ", "Bash finished"]) {
      expect(snapshots.find((m) => hasText(m, text))?.uuid).toBe(
        afterTool.uuid,
      );
    }
    const previews = snapshots.filter((m) => toolResult(m));
    const [firstPreview] = previews;
    assert(firstPreview, "Expected a Bash preview before the final result");
    expect(toolResult(firstPreview)?.content).toBe("PI_STDOUT_ONE\n");
    for (const preview of previews) {
      expect(preview.uuid).toBe(toolUuid);
      expect(toolResult(preview)?.content).toMatch(
        /^PI_STDOUT_ONE\n(?:PI_STDOUT_TWO\n)?$/,
      );
    }
    expect(live.indexOf(firstPreview)).toBeLessThan(
      live.findIndex((m) => m.uuid === toolUuid && m._isStreaming !== true),
    );
  });

  it("preserves exact assistant and tool IDs over a cold resume", {
    // Two Pi launches plus cold reader replay took 2.55s on Linux.
    timeout: 10_000,
  }, async () => {
    const f = await startPi();
    const first = await f.model.next();
    first.chatReasoning("Read the fixture and check Bash.");
    const path = join(f.project, "notes.txt");
    const [readId, bashId] = first.chatTools([
      { name: "read", args: { path } },
      { name: "bash", args: { command: "printf PI_PARALLEL_BASH" } },
    ]);
    const edit = await f.model.next();
    expect(JSON.stringify(edit.body)).toContain("OWNED_TOOL_CONTENT");
    expect(JSON.stringify(edit.body)).toContain("PI_PARALLEL_BASH");
    const [editId] = edit.chatTools([
      {
        name: "edit",
        args: {
          path,
          edits: [
            { oldText: "OWNED_TOOL_CONTENT", newText: "PI_EDITED_CONTENT" },
          ],
        },
      },
    ]);
    const firstFinal = await f.model.next();
    firstFinal.finish("PI_FIRST_DONE");
    await f.idle();
    expect(await readFile(path, "utf8")).toBe("PI_EDITED_CONTENT\n");
    const nativeId = f.nativeId();
    await stopAndCheckPid(f);
    const source = await f.source();
    await f.restart({
      resumeSessionId: nativeId,
      nativeResumeSource: source,
      initialMessage: {
        text: "PI_COLD_RESUME",
        uuid: "22222222-2222-4222-8222-222222222222",
      },
    });

    const resumed = await f.model.next();
    expect(JSON.stringify(resumed.body)).toContain("PI_FIRST_DONE");
    expect(JSON.stringify(resumed.body)).toContain("PI_COLD_RESUME");
    resumed.chatReasoning("Check the edited bytes.");
    const [resumedReadId] = resumed.chatTools([
      { name: "read", args: { path } },
    ]);
    const resumedFinal = await f.model.next();
    expect(JSON.stringify(resumedFinal.body)).toContain("PI_EDITED_CONTENT");
    resumedFinal.finish("PI_RESUMED_DONE");
    await f.idle();
    expect(f.nativeId()).toBe(nativeId);
    await stopAndCheckPid(f);

    const durable = transcriptMessages(await f.history(), "pi");
    for (const message of [
      ...f.events.filter((m) => m.type === "user" || m.type === "assistant"),
      ...durable,
    ]) {
      expectMessageIdentity(message);
    }
    const entries = await validatedEntries(source.filePath);
    const rawAssistantIds = entries.flatMap((entry) => {
      if (entry.type !== "message" || entry.message.role !== "assistant")
        return [];
      const id = entry.message.yaMessageId;
      assert(id, "Expected Pi to persist yaMessageId");
      return [id];
    });
    expect(rawAssistantIds).toHaveLength(5);
    const liveCommits = committed(f.events);
    const savedCommits = committed(durable);
    expect(
      liveCommits.filter((m) => m.type === "assistant").map((m) => m.uuid),
    ).toEqual(rawAssistantIds);
    for (const commits of [liveCommits, savedCommits]) {
      expect(
        commits
          .filter(toolResult)
          .map((m) => m.uuid)
          .sort(),
      ).toEqual(
        [readId, bashId, editId, resumedReadId]
          .map((id) => `pi-tool-result-${id}`)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      );
      const thoughts = commits
        .flatMap(blocks)
        .filter((b) => b.type === "thinking");
      expect(thoughts.map((b) => b.thinking)).toEqual([
        "Read the fixture and check Bash.",
        "Check the edited bytes.",
      ]);
    }
    expect(
      savedCommits.filter((m) => m.type === "assistant").map((m) => m.uuid),
    ).toEqual(rawAssistantIds);
    expect(f.model.requests).toHaveLength(5);
    for (const request of f.model.requests) {
      const body = JSON.stringify(request.body);
      expect(body).not.toContain("yaMessageId");
      for (const id of rawAssistantIds) expect(body).not.toContain(id);
    }

    const onUnmatchedToolResult = vi.fn();
    const rendered = compileTranscriptProjection(
      projectionMessages(durable),
      undefined,
      {
        onUnmatchedToolResult,
      },
    );
    expect(onUnmatchedToolResult).not.toHaveBeenCalled();
    expect(
      rendered
        .filter((item) => item.type === "user_prompt")
        .map((item) => item.content),
    ).toEqual(["INITIAL_NATIVE_INPUT", "PI_COLD_RESUME"]);
    expect(
      rendered
        .filter((item) => item.type === "tool_call")
        .map(({ id, toolName, status }) => [id, toolName, status]),
    ).toEqual([
      [readId, "Read", "complete"],
      [bashId, "Bash", "complete"],
      [editId, "Edit", "complete"],
      [resumedReadId, "Read", "complete"],
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "calls the owning v0 socket from real Bash with the Pi harness",
    async () => {
      const f = await startPi({
        permissionMode: "bypassPermissions",
        launch: {
          agentApi: { serverId: "pi-torture-v0", management: true },
          agentSelf: true,
        },
      });
      const request = await f.model.next();
      request.tool("bash", {
        command: [
          "set -eu",
          'test "$AGENT_LAUNCHER" = yepanywhere',
          'test "$AGENT_LAUNCH_HARNESS" = pi',
          'curl --silent --show-error --fail-with-body --write-out "\\n%{http_code}\\n" --unix-socket "$AGENT_YA_V0_SOCKET" -H "Authorization: $AGENT_YA_V0_AUTHORIZATION" "$AGENT_YA_V0_URL/v0/me"',
        ].join("\n"),
      });
      const continuation = await f.model.next();
      const isFinalToolResult = (m: SDKMessage) =>
        toolResult(m) !== undefined && m._isStreaming !== true;
      await f.message(isFinalToolResult);
      const result = f.events.find(isFinalToolResult);
      assert(result, "Expected the finalized Bash result for /v0/me");
      const tool = toolResult(result);
      expect(tool?.is_error).toBe(false);
      assert(typeof tool?.content === "string");
      const lines = tool.content.trimEnd().split("\n");
      expect(lines.pop()).toBe("200");
      expect(JSON.parse(lines.join("\n"))).toMatchObject({
        principal: { kind: "superuser" },
        server: { id: "pi-torture-v0" },
        session: { id: f.nativeId(), management: true },
      });
      continuation.finish("PI_V0_DONE");
      await f.idle();
    },
  );

  it("applies live effort and thinking-off controls on the model wire", async () => {
    const f = await startPi();
    (await f.model.next()).finish("PI_BEFORE_EFFORT");
    await f.idle();
    expect(await f.proc.setEffort("high")).toBe(true);
    expectNextInput(f, "PI_USE_HIGH_EFFORT");
    const high = await f.model.next();
    expect(high.body.reasoning_effort).toBe("high");
    high.finish("PI_HIGH_DONE");
    await f.idle();

    await f.session.setMaxThinkingTokens!(null);
    expectNextInput(f, "PI_DISABLE_THINKING");
    const off = await f.model.next();
    expect(off.body.reasoning_effort).toBeUndefined();
    off.finish("PI_THINKING_OFF_DONE");
    await f.idle();

    const commands = await f.proc.supportedCommands();
    expect(commands).toContainEqual(
      expect.objectContaining({
        name: "compact",
        invocation: { kind: "native", prefix: "/" },
      }),
    );
    expect(commands?.map((command) => command.name)).not.toContain(
      "yep-anywhere-effort-retry",
    );
    const context = await f.session.getContextBreakdown!();
    expect(context).toMatchObject({ model: "owned/m1", maxTokens: 100_000 });
    expect(Number.isInteger(context.totalTokens)).toBe(true);
    expect(context.totalTokens).toBeGreaterThanOrEqual(0);
    expect(context.totalTokens).toBeLessThan(context.maxTokens);
    expect(
      context.categories.map(({ kind, tokens }) => [kind, tokens]),
    ).toEqual([
      ["used", context.totalTokens],
      ["free", context.maxTokens - context.totalTokens],
    ]);
  });

  it("retries a Qwen4 refusal at low when effort is unset", async () => {
    const f = await startPi();
    const initial = await f.model.next();
    expect(initial.body.reasoning_effort).toBe("medium");
    initial.fail(
      400,
      "unsupported reasoning_effort value: 'medium', expected one of ('xhigh', 'high', 'low', 'off')",
    );
    const retry = await f.model.next();
    expect(retry.body.reasoning_effort).toBe("low");
    expect(JSON.stringify(retry.body)).toContain("INITIAL_NATIVE_INPUT");
    retry.finish("PI_RETRY_DONE");
    await f.idle();
    expect(f.model.requests).toHaveLength(2);
    expect(f.events.filter((m) => m.type === "result")).toHaveLength(1);
    expect(committed(f.events).some((m) => hasText(m, "PI_RETRY_DONE"))).toBe(
      true,
    );

    await f.stop();
    const durable = transcriptMessages(await f.history(), "pi");
    expect(durable.filter((m) => m.type === "user")).toHaveLength(1);
    expect(durable.some((m) => hasText(m, "PI_RETRY_DONE"))).toBe(true);
  });

  it("forks at the rendered assistant ID and reloads a real compact boundary", async () => {
    const f = await startPi({ piKeepRecentTokens: 0 });
    const firstText = "PI_FORK_ANCHOR " + "Owned context. ".repeat(200);
    (await f.model.next()).finish(firstText);
    await f.idle();
    expectNextInput(f, "PI_AFTER_FORK_ANCHOR");
    (await f.model.next()).finish("PI_AFTER_FORK_REPLY");
    await f.idle();

    const source = await f.source();
    const durable = transcriptMessages(await f.history(), "pi");
    const anchor = compileTranscriptProjection(
      projectionMessages(durable),
    ).find((item) => item.type === "text" && item.text === firstText);
    const anchorId = anchor?.sourceMessages[0]?.uuid;
    assert(anchorId, "Expected an assistant ID from the rendered transcript");
    const entries = await validatedEntries(source.filePath);
    const cutoff = entries.findIndex(
      (entry) =>
        entry.type === "message" && entry.message.yaMessageId === anchorId,
    );
    expect(cutoff).toBeGreaterThan(0);
    expect(cutoff).toBeLessThan(entries.length - 1);
    const provider = new PiProvider({
      sessionsDir: f.environment.PI_SESSIONS_DIR,
    });
    const fork = await provider.forkSession({
      cwd: f.project,
      nativeSessionId: source.native.id,
      nativeSource: source,
      upToMessageId: anchorId,
    });
    assert(fork.filePath);
    const [header, ...prefix] = await validatedEntries(fork.filePath);
    expect(fork.nativeSessionId).not.toBe(source.native.id);
    expect(header).toMatchObject({
      type: "session",
      id: fork.nativeSessionId,
      parentSession: source.filePath,
    });
    expect(prefix).toEqual(entries.slice(1, cutoff + 1));

    const compact = f.proc.runProviderCommand(
      "/compact",
      "Preserve fixture facts",
    );
    const nextSummary = () =>
      Promise.race([
        f.model.next(),
        compact.then((result) => {
          throw Error(
            `Pi compaction completed before its next summary request: ${JSON.stringify(result)}`,
          );
        }),
      ]);
    const historySummary = await nextSummary();
    expect(JSON.stringify(historySummary.body)).toContain("PI_FORK_ANCHOR");
    historySummary.finish("PI_TORTURE_COMPACT_SUMMARY");
    // Pi keeps the last assistant entry and separately summarizes its turn prefix.
    const turnSummary = await nextSummary();
    expect(JSON.stringify(turnSummary.body)).toContain("PI_AFTER_FORK_ANCHOR");
    turnSummary.finish("PI_TORTURE_TURN_SUMMARY");
    expect(await compact).toMatchObject({
      handled: true,
      completion: "completed",
    });
    // Passive compaction boundaries must drain live while idle, before any
    // subsequent user message is queued.
    await vi.waitFor(() => {
      expect(
        f.events.some(
          (event) =>
            event.type === "system" && event.subtype === "compact_boundary",
        ),
      ).toBe(true);
    });
    await stopAndCheckPid(f);

    const compacted = await validatedEntries(source.filePath);
    const entry = compacted.find((row) => row.type === "compaction");
    assert(entry);
    expect(entry.summary).toContain("PI_TORTURE_COMPACT_SUMMARY");
    expect(entry.summary).toContain("PI_TORTURE_TURN_SUMMARY");
    const liveBoundaries = f.events.filter(
      (event) =>
        event.type === "system" && event.subtype === "compact_boundary",
    );
    expect(liveBoundaries).toEqual([
      expect.objectContaining({
        type: "system",
        subtype: "compact_boundary",
        uuid: entry.id,
        timestamp: entry.timestamp,
      }),
    ]);
    const reloaded = transcriptMessages(await f.history(), "pi");
    expect(reloaded.filter((m) => m.subtype === "compact_boundary")).toEqual([
      expect.objectContaining({
        type: "system",
        uuid: entry.id,
        timestamp: entry.timestamp,
        compactSummaryText: entry.summary,
      }),
    ]);
  });
});
