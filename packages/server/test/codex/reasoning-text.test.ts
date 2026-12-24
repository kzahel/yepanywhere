import {
  convertNotificationToSDKMessages,
  createLiveEventState,
} from "../../src/sdk/providers/codex-live-event-conversion.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseCodexSessionEntry,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  prepareConversation,
  selectConversation,
  serializeConversationSnapshot,
} from "../../src/conversation/conversation-projection.js";
import { readConversationFile } from "../../src/conversation/conversation-reader.js";
import { normalizeThreadItem } from "../../src/sdk/providers/codex-item-conversion.js";
import { CodexSessionReader } from "../../src/sessions/codex-reader.js";
import { readIssueTextBatch } from "../../src/sessions/issue-text-reader.js";
import { normalizeSession } from "../../src/sessions/normalization.js";
import { codexSessionFixture } from "../sessions/provider-session-fixtures.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true });
});

const timestamp = "2026-01-01T00:00:00.000Z";
const sessionId = "01a00000-0000-7000-8000-000000000001";
const RAW = "Weigh the synthetic options.";

/** The reasoning item Codex persists for a local OpenAI-compatible model. */
const localReasoning = {
  type: "reasoning",
  id: "rs_local",
  summary: [],
  content: [{ type: "reasoning_text", text: RAW }],
  encrypted_content: null,
};

const rollout = [
  {
    type: "session_meta",
    payload: {
      id: sessionId,
      timestamp,
      cwd: "/test/project",
      model_provider: "local",
    },
  },
  {
    type: "response_item",
    payload: {
      type: "message",
      id: "user-1",
      role: "user",
      content: [{ type: "input_text", text: "Choose one" }],
    },
  },
  {
    type: "event_msg",
    payload: { type: "user_message", message: "Choose one" },
  },
  { type: "response_item", payload: localReasoning },
  {
    type: "response_item",
    payload: {
      type: "message",
      id: "msg-1",
      role: "assistant",
      content: [{ type: "output_text", text: "The first one" }],
    },
  },
].map((entry) => ({ timestamp, ...entry }));

async function rolloutFile() {
  const directory = await mkdtemp(join(tmpdir(), "codex-reasoning-"));
  directories.push(directory);
  const path = join(directory, `${sessionId}.jsonl`);
  await writeFile(
    path,
    `${rollout.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
  return { directory, path };
}

function thinkingRows(
  messages: readonly {
    uuid?: string;
    message?: { content?: string | { type: string; thinking?: string }[] };
  }[],
) {
  return messages.flatMap((message) => {
    const content = message.message?.content;
    return Array.isArray(content)
      ? content
          .filter((block) => block.type === "thinking")
          .map((block) => [message.uuid, block.thinking])
      : [];
  });
}

function normalizeReasoning(payload: Record<string, unknown>) {
  const entry = parseCodexSessionEntry({
    timestamp,
    type: "response_item",
    payload: { type: "reasoning", id: "rs_1", ...payload },
  });
  if (!entry) throw new Error("Entry was not parsed");
  return normalizeSession(
    codexSessionFixture([entry], {
      id: "test-session",
      title: "Test",
      provider: "codex-oss",
      from: timestamp,
      to: timestamp,
    }),
  ).messages;
}

const summary = (text: string) => [{ type: "summary_text", text }];
const content = (...texts: string[]) =>
  texts.map((text) => ({ type: "reasoning_text", text }));

describe("durable Codex reasoning", () => {
  it.each([
    ["an empty summary", { summary: [], content: content(RAW) }, RAW],
    ["an omitted summary", { content: content(RAW) }, RAW],
    [
      "a blank summary",
      { summary: summary(" \n"), content: content(RAW) },
      RAW,
    ],
    ["several parts", { summary: [], content: content("a", "b") }, "a\nb"],
    ["a text part", { content: [{ type: "text", text: RAW }] }, RAW],
    ["string content", { content: RAW }, RAW],
    [
      "both, preferring the summary",
      { summary: summary("Short"), content: content(RAW) },
      "Short",
    ],
  ])("shows the text of %s", (_name, payload, expected) => {
    expect(thinkingRows(normalizeReasoning(payload))).toEqual([
      ["rs_1", expected],
    ]);
  });

  it.each([
    ["empty arrays", { summary: [], content: [] }],
    ["blank text", { summary: summary(" "), content: content("\n") }],
    ["null content", { summary: [], content: null }],
    [
      "unreadable parts",
      {
        content: [
          null,
          1,
          { type: "reasoning_text" },
          { type: "other", text: "x" },
        ],
      },
    ],
  ])("adds no row for %s", (_name, payload) => {
    expect(
      normalizeReasoning({ ...payload, encrypted_content: "opaque" }),
    ).toEqual([]);
  });

  it("survives a reload through the session reader", async () => {
    const { directory } = await rolloutFile();
    const loaded = await new CodexSessionReader({
      sessionsDir: directory,
    }).getSession(sessionId, "test-project" as UrlProjectId);
    if (!loaded) throw new Error("Session was not found");
    expect(thinkingRows(normalizeSession(loaded).messages)).toEqual([
      ["rs_local", RAW],
    ]);
  });

  it("reaches v0 acquisition but not v0 output or content search", async () => {
    const { path } = await rolloutFile();
    const signal = new AbortController().signal;
    const read = await readConversationFile({
      path,
      provider: "codex",
      sessionId,
      signal,
    });
    expect(thinkingRows(read.messages)).toEqual([["rs_local", RAW]]);
    const snapshot = JSON.stringify(
      serializeConversationSnapshot(
        selectConversation(
          prepareConversation(read),
          { sessionId, maxMessages: 20, anchorMessageId: null },
          { subscriptionId: "test", sequence: 0 },
        ),
      ),
    );
    expect(snapshot).toContain("The first one");
    expect(snapshot).not.toContain(RAW);

    const batch = await readIssueTextBatch("codex", [{ path }], { signal });
    expect(batch.messages.map((message) => message.text)).toEqual([
      "Choose one",
      "The first one",
    ]);
  });
});

it("falls back to live app-server content when the summary is blank", () => {
  expect(
    normalizeThreadItem({
      id: "rs_1",
      type: "reasoning",
      text: " \n ",
      summary: [""],
      content: [RAW],
    }),
  ).toEqual({ id: "rs_1", type: "reasoning", text: RAW });
});

it("replaces raw streaming reasoning with a readable summary under the same ID", () => {
  const state = createLiveEventState();
  const turn = { threadId: sessionId, turnId: "turn-1" };
  const itemId = "rs_local";
  const convert = (method: string, params: object) =>
    convertNotificationToSDKMessages(
      { method, params: { ...turn, itemId, ...params } },
      sessionId,
      new Map(),
      state,
    );
  const raw = (delta: string, contentIndex: number) =>
    convert("item/reasoning/textDelta", { delta, contentIndex });
  const summaryDelta = (delta: string) =>
    convert("item/reasoning/summaryTextDelta", { delta, summaryIndex: 0 });

  expect(thinkingRows(raw("First", 0))).toEqual([[itemId, "First"]]);
  expect(thinkingRows(raw(" reasoning", 0))).toEqual([
    [itemId, "First reasoning"],
  ]);
  expect(summaryDelta(" ")).toEqual([]);
  expect(thinkingRows(raw("Second part", 1))).toEqual([
    [itemId, "First reasoning\nSecond part"],
  ]);
  expect(thinkingRows(summaryDelta("Summary"))).toEqual([[itemId, "Summary"]]);
  expect(raw(" continues", 1)).toEqual([]);
  const complete = convert("item/completed", {
    item: {
      id: itemId,
      type: "reasoning",
      text: " ",
      summary: ["Summary"],
      content: ["First reasoning", "Second part continues"],
    },
  });
  expect(thinkingRows(complete)).toEqual([[itemId, "Summary"]]);
  expect(complete[0]?._isStreaming).toBeUndefined();
  expect(state.streamingReasoningByItemKey.size).toBe(0);
});
