import type { CodexSessionEntry } from "@yep-anywhere/shared";
import { compileTranscriptProjection } from "@yep-anywhere/shared/transcript/compiler";
import type { Message } from "@yep-anywhere/shared/transcript/message";
import { describe, expect, it } from "vitest";
import {
  convertNotificationToSDKMessages,
  createLiveEventState,
} from "../../src/sdk/providers/codex-live-event-conversion.js";
import { normalizeSession } from "../../src/sessions/normalization.js";
import {
  MODEL,
  ROOT,
  activity,
  spawned,
  succeeded,
} from "../support/codex-subagent-frames.js";
import { codexSessionFixture } from "../sessions/provider-session-fixtures.js";

const TOKEN = `gAAAAAB${"x".repeat(91)}==`;
const timestamp = "2026-12-23T10:00:00.000Z";

/** What the parent's stream delivers: its own thread's frames only. */
function live(frames: Array<{ method: string; params: { threadId: string } }>) {
  const state = createLiveEventState();
  return frames
    .filter(({ params }) => params.threadId === ROOT)
    .flatMap((frame) =>
      convertNotificationToSDKMessages(
        frame as never,
        "session-1",
        new Map(),
        state,
      ),
    ) as unknown as Message[];
}

const response = (payload: object) =>
  ({ type: "response_item", timestamp, payload }) as CodexSessionEntry;
const saved = (kind: string, id: string, name: string) =>
  ({
    type: "event_msg",
    timestamp,
    payload: {
      type: "item_completed",
      thread_id: ROOT,
      turn_id: "root-turn",
      item: {
        type: "SubAgentActivity",
        id,
        kind,
        agent_thread_id: name,
        agent_path: `/root/${name}`,
        model: kind === "started" ? MODEL : null,
        reasoning_effort: null,
      },
    },
  }) as CodexSessionEntry;
/** The rollout's order: the call, the child's start, then the answer. */
const savedLaunch = (name: string, output: string, started = true) => [
  response({
    type: "function_call",
    name: "spawn_agent",
    namespace: "collaboration",
    call_id: `call-started-${name}`,
    arguments: JSON.stringify({ task_name: name, message: TOKEN }),
  }),
  ...(started ? [saved("started", `call-started-${name}`, name)] : []),
  response({
    type: "function_call_output",
    call_id: `call-started-${name}`,
    output,
  }),
];
const reload = (entries: CodexSessionEntry[]) =>
  normalizeSession(
    codexSessionFixture(entries, {
      id: "session-1",
      title: "Session",
      provider: "codex",
      from: timestamp,
      to: timestamp,
    }),
  ).messages as unknown as Message[];

const rows = (messages: Message[]) =>
  compileTranscriptProjection(messages).map((item) =>
    item.type === "tool_call"
      ? {
          id: item.id,
          tool: item.toolName,
          input: item.toolInput,
          status: item.status,
          result: item.toolResult?.structured,
        }
      : item.type === "system"
        ? { text: item.content }
        : item.type,
  );
const ids = (messages: Message[]) => messages.map(({ uuid }) => uuid);
const launched = (name: string) => ({
  id: `call-started-${name}`,
  tool: "spawn_agent",
  input: { task_name: name },
  status: "complete",
  // The call names no model, so its row shows the one Codex chose.
  result: { task_name: `/root/${name}`, model: MODEL, agent_id: name },
});

describe("Codex subagent activity", () => {
  it("shows a launch when the child starts, as the saved call will", () => {
    const frames = spawned("probe_quick");
    // Codex names the child before the item completes.
    expect(rows(live(frames.slice(0, 1)))).toMatchObject([
      { ...launched("probe_quick"), status: "pending", result: undefined },
    ]);
    const streamed = live(frames);
    expect(rows(streamed)).toEqual([launched("probe_quick")]);

    const persisted = reload(
      savedLaunch("probe_quick", '{"task_name":"/root/probe_quick"}'),
    );
    expect(rows(persisted)).toEqual([launched("probe_quick")]);
    expect(ids(persisted)).toEqual([...new Set(ids(streamed))]);
  });

  it("reports only an interruption in words, live and on reload", () => {
    const frames = [
      ...spawned("probe_quick"),
      ...activity("interacted", "probe_quick"),
      ...succeeded("probe_quick"),
      ...activity("interrupted", "probe_quick"),
    ];
    const streamed = live(frames);
    const notice = { text: "Subagent interrupted: probe_quick" };
    expect(rows(streamed).slice(0, 2)).toEqual([
      launched("probe_quick"),
      notice,
    ]);
    const persisted = reload([
      ...savedLaunch("probe_quick", '{"task_name":"/root/probe_quick"}'),
      saved("interacted", "call-interacted-probe_quick", "probe_quick"),
      saved("completed", "subagent-completed-1", "probe_quick"),
      saved("interrupted", "call-interrupted-probe_quick", "probe_quick"),
    ]);
    expect(rows(persisted)).toEqual([launched("probe_quick"), notice]);
    expect(ids(persisted)).toEqual([...new Set(ids(streamed))]);
  });

  it("keeps the notice and the row positions of older rollouts", () => {
    const old = (kind: string) =>
      ({
        type: "event_msg",
        timestamp,
        payload: {
          type: "sub_agent_activity",
          event_id: `event-${kind}`,
          agent_thread_id: "thread-1",
          agent_path: "/root/docs/review",
          kind,
        },
      }) as CodexSessionEntry;
    const messages = reload([old("started"), old("interrupted")]);
    expect(rows(messages)).toEqual([{ text: "Subagent interrupted: review" }]);
    const alone = reload([old("interrupted")]);
    expect(ids(messages)).not.toEqual(ids(alone));
  });

  it("does not name a child for a launch that Codex refused", () => {
    const refusal = "agent path `/root/probe_quick` already exists";
    const [row] = rows(reload(savedLaunch("probe_quick", refusal, false)));
    expect(row).toMatchObject({ id: "call-started-probe_quick" });
    expect(row).not.toHaveProperty("result.agent_id");
  });
});
