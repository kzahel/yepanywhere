import { compileTranscriptProjection } from "@yep-anywhere/shared/transcript/compiler";
import type { UrlProjectId } from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import type { Message, SessionMetadata } from "../../../types";
import {
  projectConversationView,
  selectConversationThinkingPreviews,
} from "../conversationView";
import {
  createInitialSessionDetailState,
  reduceSessionDetailActions,
  reduceSessionDetailState,
} from "../transcriptReducer";
import type { SessionDetailAction } from "../types";

const piSession: SessionMetadata = {
  id: "01a28a7f-f613-7598-bac0-7592d15146ad",
  projectId: "proj-pi" as UrlProjectId,
  provider: "pi",
  title: "Initial prompt",
  fullTitle: "Initial prompt",
  createdAt: "2026-12-18T18:52:51.604Z",
  updatedAt: "2026-12-18T18:53:28.141Z",
  messageCount: 2,
  ownership: { owner: "none" },
};

const turn1Persisted: Message[] = [
  {
    type: "user",
    uuid: "0e1d6d15",
    timestamp: "2026-12-18T18:52:51.746Z",
    role: "user",
    message: { role: "user", content: "Read package.json" },
  },
  {
    type: "assistant",
    uuid: "3b4d665f",
    timestamp: "2026-12-18T18:52:56.815Z",
    role: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Turn 1 thought" },
        { type: "text", text: "Turn 1 answer" },
      ],
    },
  },
];

// Turn 2 resumed 3 hours later: thinking + Bash call + final answer.
const turn2LiveStream: Message[] = [
  {
    type: "user",
    uuid: "ya-live-user-2",
    tempId: "temp-turn-2",
    timestamp: "2026-12-18T21:30:00.010Z",
    message: { role: "user", content: "Run tests and summarize" },
  },
  {
    type: "assistant",
    uuid: "pi-step-1",
    _isStreaming: true,
    timestamp: "2026-12-18T21:30:01.000Z",
    message: {
      role: "assistant",
      content: [{ type: "thinking", thinking: "Partial thought..." }],
    },
  },
  {
    type: "assistant",
    uuid: "pi-step-1",
    timestamp: "2026-12-18T21:30:18.020Z",
    role: "assistant",
    toolUse: {
      id: "call_bash_1",
      name: "Bash",
      input: { command: "pnpm test" },
    },
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Full thought for bash step" },
        {
          type: "tool_use",
          id: "call_bash_1",
          name: "Bash",
          input: { command: "pnpm test" },
        },
      ],
    },
  },
  {
    type: "user",
    uuid: "pi-tool-result-call_bash_1",
    _isStreaming: true,
    timestamp: "2026-12-18T21:30:19.000Z",
    toolUseResult: { stdout: "running...", stderr: "", interrupted: false },
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call_bash_1",
          is_error: false,
          content: "running...",
        },
      ],
    },
  },
  {
    type: "user",
    uuid: "pi-tool-result-call_bash_1",
    timestamp: "2026-12-18T21:30:20.015Z",
    toolUseResult: { stdout: "27 passed", stderr: "", interrupted: false },
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call_bash_1",
          is_error: false,
          content: "27 passed",
        },
      ],
    },
  },
  {
    type: "assistant",
    uuid: "pi-step-2",
    _isStreaming: true,
    timestamp: "2026-12-18T21:30:21.000Z",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Summarizing..." },
        { type: "text", text: "All 27" },
      ],
    },
  },
  {
    type: "assistant",
    uuid: "pi-step-2",
    timestamp: "2026-12-18T21:30:35.025Z",
    role: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Summarizing final results" },
        { type: "text", text: "All 27 tests passed." },
      ],
    },
  },
];

// The saved user has a native node ID. Assistant replies and tool results
// share IDs with live rows even when timestamps differ.
const turn2Persisted: Message[] = [
  {
    type: "user",
    uuid: "a1000001",
    timestamp: "2026-12-18T21:30:00.005Z",
    role: "user",
    message: { role: "user", content: "Run tests and summarize" },
  },
  {
    type: "assistant",
    uuid: "pi-step-1",
    timestamp: "2026-12-18T21:30:12.000Z",
    role: "assistant",
    toolUse: {
      id: "call_bash_1",
      name: "Bash",
      input: { command: "pnpm test" },
    },
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Full thought for bash step" },
        {
          type: "tool_use",
          id: "call_bash_1",
          name: "Bash",
          input: { command: "pnpm test" },
        },
      ],
    },
  },
  {
    type: "user",
    uuid: "pi-tool-result-call_bash_1",
    timestamp: "2026-12-18T21:30:14.000Z",
    role: "user",
    toolUseResult: { stdout: "27 passed", stderr: "", interrupted: false },
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call_bash_1",
          is_error: false,
          content: "27 passed",
        },
      ],
    },
  },
  {
    type: "assistant",
    uuid: "pi-step-2",
    timestamp: "2026-12-18T21:30:30.000Z",
    role: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Summarizing final results" },
        { type: "text", text: "All 27 tests passed." },
      ],
    },
  },
];

function summarizeConversation(messages: Message[]) {
  const compiled = compileTranscriptProjection(messages);
  const projected = projectConversationView(compiled, {
    active: false,
    nowMs: Date.parse("2026-12-18T21:31:00.000Z"),
  });
  return projected.map((item) => {
    if (item.type === "user_prompt") {
      return { type: item.type, content: item.content };
    }
    if (item.type === "text") {
      return { type: item.type, text: item.text };
    }
    if (item.type === "conversation_activity") {
      return {
        type: item.type,
        activityCount: item.activityCount,
        thinkingPreviews: item.thinkingPreviews?.map((p) => ({
          kind: p.kind,
          status: p.status,
          thinking: p.thinking,
        })),
      };
    }
    return { type: item.type };
  });
}

describe("Pi resume, streaming-off, and Conversation view convergence", () => {
  it("suppresses streaming deltas when streamingEnabled=false and converges with cold reload on catch-up", () => {
    let state = reduceSessionDetailState(createInitialSessionDetailState(), {
      type: "loadPersistedTranscript",
      session: piSession,
      messages: turn1Persisted,
    });

    let streamingDeltaMutations = 0;
    for (const incoming of turn2LiveStream) {
      const prevMessages = state.messages;
      state = reduceSessionDetailState(state, {
        type: "applyStreamMessage",
        message: incoming,
        streamingEnabled: false,
      });
      if (incoming._isStreaming && state.messages !== prevMessages) {
        streamingDeltaMutations += 1;
      }
    }

    expect(streamingDeltaMutations).toBe(0);
    // Resumed live messages stay strictly after Turn 1 history.
    expect(state.messages.map((m) => m.uuid)).toEqual([
      "0e1d6d15",
      "3b4d665f",
      "ya-live-user-2",
      "pi-step-1",
      "pi-tool-result-call_bash_1",
      "pi-step-2",
    ]);

    const afterCatchup = reduceSessionDetailState(state, {
      type: "applyCatchupMessages",
      messages: [...turn1Persisted, ...turn2Persisted],
    });
    const coldReload = reduceSessionDetailState(
      createInitialSessionDetailState(),
      {
        type: "loadPersistedTranscript",
        session: piSession,
        messages: [...turn1Persisted, ...turn2Persisted],
      },
    );

    expect(afterCatchup.messages.map((m) => m.uuid)).toEqual(
      coldReload.messages.map((m) => m.uuid),
    );
    expect(afterCatchup.messages.every((m) => m._source === "jsonl")).toBe(
      true,
    );
    expect(summarizeConversation(afterCatchup.messages)).toEqual(
      summarizeConversation(coldReload.messages),
    );
  });

  it("drops replay of saved Pi IDs and keeps distinct replies with identical content", () => {
    const persisted = reduceSessionDetailState(
      createInitialSessionDetailState(),
      {
        type: "loadPersistedTranscript",
        session: piSession,
        messages: [...turn1Persisted, ...turn2Persisted],
      },
    );
    const live = turn2LiveStream.at(-1)!;
    const replay = reduceSessionDetailState(persisted, {
      type: "applyStreamMessage",
      message: { ...live, isReplay: true },
    });
    expect(replay).toBe(persisted);

    const saved = turn2Persisted.at(-1)!;
    const distinct = reduceSessionDetailState(replay, {
      type: "applyStreamMessage",
      message: { ...saved, uuid: "different-assistant-id", isReplay: true },
    });
    expect(distinct.messages.slice(-2).map((message) => message.uuid)).toEqual([
      "pi-step-2",
      "different-assistant-id",
    ]);
  });

  it("shows streaming thinking alongside the previous completed thought in Conversation view when streamingEnabled=true", () => {
    const actions: SessionDetailAction[] = [
      {
        type: "loadPersistedTranscript",
        session: piSession,
        messages: turn1Persisted,
      },
      {
        type: "applyStreamMessage",
        message: turn2LiveStream[0]!,
        streamingEnabled: true,
      },
      {
        type: "applyStreamMessage",
        message: turn2LiveStream[1]!, // _isStreaming thinking snapshot
        streamingEnabled: true,
      },
    ];
    const midStream = reduceSessionDetailActions(actions);
    const previews = selectConversationThinkingPreviews(
      compileTranscriptProjection(midStream.messages),
    );
    expect(
      previews.map((p) => ({
        kind: p.kind,
        status: p.status,
        thinking: p.thinking,
      })),
    ).toEqual([
      { kind: "current", status: "streaming", thinking: "Partial thought..." },
    ]);

    // After step 1 commits and step 2 starts streaming, Conversation view
    // keeps both the active streaming thought and the previous completed one.
    const step2MidStream = reduceSessionDetailActions(
      turn2LiveStream.slice(2, 6).map((message) => ({
        type: "applyStreamMessage" as const,
        message,
        streamingEnabled: true,
      })),
      midStream,
    );
    const step2Previews = selectConversationThinkingPreviews(
      compileTranscriptProjection(step2MidStream.messages),
    );
    expect(
      step2Previews.map((p) => ({
        kind: p.kind,
        status: p.status,
        thinking: p.thinking,
      })),
    ).toEqual([
      { kind: "current", status: "streaming", thinking: "Summarizing..." },
      {
        kind: "previous",
        status: "complete",
        thinking: "Full thought for bash step",
      },
    ]);
  });
});
