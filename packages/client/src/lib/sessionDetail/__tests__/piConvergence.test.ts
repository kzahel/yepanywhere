import { compileTranscriptProjection } from "@yep-anywhere/shared/transcript/compiler";
import type { UrlProjectId } from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import { getProvider } from "../../../providers/registry";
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
    if (item.type === "system") {
      return { type: item.type, subtype: item.subtype };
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

const PATCH =
  "--- src/app.ts\n+++ src/app.ts\n@@ -1,1 +1,1 @@\n-const port = 3000;\n+const port = 4000;\n";

function piUser(uuid: string, timestamp: string, content: string): Message {
  return {
    type: "user",
    uuid,
    timestamp,
    role: "user",
    message: { role: "user", content },
  };
}

function piAssistant(
  uuid: string,
  timestamp: string,
  content: Record<string, unknown>[],
  streaming = false,
): Message {
  return {
    type: "assistant",
    uuid,
    timestamp,
    ...(streaming ? { _isStreaming: true } : { role: "assistant" as const }),
    message: { role: "assistant", content },
  } as Message;
}

function piToolResult(
  toolCallId: string,
  timestamp: string,
  content: string,
  toolUseResult: unknown,
  streaming = false,
): Message {
  return {
    type: "user",
    uuid: `pi-tool-result-${toolCallId}`,
    timestamp,
    ...(streaming ? { _isStreaming: true } : { role: "user" as const }),
    toolUseResult,
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: toolCallId,
          is_error: false,
          content,
        },
      ],
    },
  } as Message;
}

const readUse = {
  type: "tool_use",
  id: "call_read_1",
  name: "Read",
  input: { file_path: "src/app.ts" },
};
const bashUse = {
  type: "tool_use",
  id: "call_bash_2",
  name: "Bash",
  input: { command: "pnpm test --run" },
};
const editInput = {
  file_path: "src/app.ts",
  old_string: "const port = 3000;",
  new_string: "const port = 4000;",
};
const editUse = { type: "tool_use", id: "call_edit_1", name: "Edit" };

// One Pi step calls Read and Bash in parallel; Bash finishes last. The next
// step edits, and Pi re-commits that step once the result's patch is known.
const parallelLive: Message[] = [
  {
    ...piUser(
      "ya-live-user-3",
      "2026-12-18T22:00:00.010Z",
      "Bump the port and test",
    ),
    tempId: "temp-turn-3",
  },
  piAssistant(
    "pi-par-1",
    "2026-12-18T22:00:01.000Z",
    [{ type: "thinking", thinking: "Read and test at once" }],
    true,
  ),
  piAssistant("pi-par-1", "2026-12-18T22:00:02.000Z", [
    { type: "thinking", thinking: "Read and test at once" },
    readUse,
    bashUse,
  ]),
  piToolResult(
    "call_bash_2",
    "2026-12-18T22:00:02.500Z",
    "running",
    { stdout: "running", stderr: "", interrupted: false },
    true,
  ),
  piToolResult(
    "call_read_1",
    "2026-12-18T22:00:02.600Z",
    "const port = 3000;\n",
    {
      type: "text",
      file: {
        filePath: "src/app.ts",
        content: "const port = 3000;\n",
        numLines: 1,
        startLine: 1,
        totalLines: 1,
      },
    },
  ),
  piToolResult("call_bash_2", "2026-12-18T22:00:04.000Z", "12 passed", {
    stdout: "12 passed",
    stderr: "",
    interrupted: false,
  }),
  piAssistant("pi-par-2", "2026-12-18T22:00:05.000Z", [
    { ...editUse, input: editInput },
  ]),
  piToolResult(
    "call_edit_1",
    "2026-12-18T22:00:05.200Z",
    "Successfully replaced 1 block(s) in src/app.ts.",
    { filePath: "src/app.ts" },
  ),
  piAssistant("pi-par-2", "2026-12-18T22:00:05.210Z", [
    {
      ...editUse,
      input: { ...editInput, rawPatch: PATCH, _rawPatch: PATCH },
    },
  ]),
  piAssistant("pi-par-3", "2026-12-18T22:00:06.000Z", [
    { type: "text", text: "Port is 4000; 12 tests pass." },
  ]),
];

// The saved file holds each result once, in tool-call order, with the patch.
const parallelPersisted: Message[] = [
  piUser("a3000001", "2026-12-18T22:00:00.005Z", "Bump the port and test"),
  piAssistant("pi-par-1", "2026-12-18T22:00:01.900Z", [
    { type: "thinking", thinking: "Read and test at once" },
    readUse,
    bashUse,
  ]),
  piToolResult(
    "call_read_1",
    "2026-12-18T22:00:02.600Z",
    "const port = 3000;\n",
    {
      type: "text",
      file: {
        filePath: "src/app.ts",
        content: "const port = 3000;\n",
        numLines: 1,
        startLine: 1,
        totalLines: 1,
      },
    },
  ),
  piToolResult("call_bash_2", "2026-12-18T22:00:04.000Z", "12 passed", {
    stdout: "12 passed",
    stderr: "",
    interrupted: false,
  }),
  piAssistant("pi-par-2", "2026-12-18T22:00:04.900Z", [
    {
      ...editUse,
      input: { ...editInput, rawPatch: PATCH, _rawPatch: PATCH },
    },
  ]),
  piToolResult(
    "call_edit_1",
    "2026-12-18T22:00:05.200Z",
    "Successfully replaced 1 block(s) in src/app.ts.",
    { filePath: "src/app.ts" },
  ),
  piAssistant("pi-par-3", "2026-12-18T22:00:05.900Z", [
    { type: "text", text: "Port is 4000; 12 tests pass." },
  ]),
];

const compactLive: Message = {
  type: "system",
  subtype: "compact_boundary",
  uuid: "c0ffee01",
  timestamp: "2026-12-18T21:45:00.000Z",
  content: "Context compacted",
  compactSummaryText: "Ran the test suite; all 27 tests passed.",
  compactMetadata: { trigger: "auto", preTokens: 81234 },
} as Message;

// The reader rebuilds the boundary from the saved compaction node, without
// knowing the trigger: identity and timestamp are the extension's.
const compactPersisted: Message = {
  ...compactLive,
  compactMetadata: { trigger: "unknown", preTokens: 81234 },
} as Message;

function feed(
  state: ReturnType<typeof createInitialSessionDetailState>,
  messages: Message[],
  options: { streamingEnabled?: boolean; fromBufferedReplay?: boolean } = {},
) {
  return reduceSessionDetailActions(
    messages.map((message) => ({
      type: "applyStreamMessage" as const,
      message,
      ...options,
    })),
    state,
  );
}

function coldLoad(messages: Message[]) {
  return reduceSessionDetailState(createInitialSessionDetailState(), {
    type: "loadPersistedTranscript",
    session: piSession,
    messages,
  });
}

function toolSummary(messages: Message[]) {
  return compileTranscriptProjection(messages).flatMap((item) =>
    item.type === "tool_call"
      ? [
          {
            id: item.id,
            name: item.toolName,
            status: item.status,
            result: item.toolResult?.content,
          },
        ]
      : [],
  );
}

describe("Pi deterministic-ID convergence: parallel tools, compaction, replay", () => {
  it("declares durable identity without approximate dedup", () => {
    expect(getProvider("pi").capabilities).toMatchObject({
      usesDurableOrderAnchors: true,
      usesDurableReplayIdentity: true,
      needsApproxMessageDedup: false,
      dedupSelfSendUserEchoes: true,
    });
  });

  it("converges parallel Read+Bash and an Edit patch re-commit by ID alone", () => {
    const base = coldLoad([...turn1Persisted, ...turn2Persisted]);
    const live = feed(base, parallelLive, { streamingEnabled: true });

    const liveIds = live.messages.map((m) => m.uuid);
    expect(new Set(liveIds).size).toBe(liveIds.length);
    expect(liveIds.slice(-7)).toEqual([
      "ya-live-user-3",
      "pi-par-1",
      "pi-tool-result-call_bash_2",
      "pi-tool-result-call_read_1",
      "pi-par-2",
      "pi-tool-result-call_edit_1",
      "pi-par-3",
    ]);
    // The re-commit replaced the Edit step in place, carrying the patch.
    const editStep = live.messages.find((m) => m.uuid === "pi-par-2");
    expect(JSON.stringify(editStep?.message)).toContain('"rawPatch"');
    const expectedTools = [
      {
        id: "call_bash_1",
        name: "Bash",
        status: "complete",
        result: "27 passed",
      },
      {
        id: "call_read_1",
        name: "Read",
        status: "complete",
        result: "const port = 3000;\n",
      },
      {
        id: "call_bash_2",
        name: "Bash",
        status: "complete",
        result: "12 passed",
      },
      {
        id: "call_edit_1",
        name: "Edit",
        status: "complete",
        result: "Successfully replaced 1 block(s) in src/app.ts.",
      },
    ];
    expect(toolSummary(live.messages)).toEqual(expectedTools);

    const all = [...turn1Persisted, ...turn2Persisted, ...parallelPersisted];
    const afterCatchup = reduceSessionDetailState(live, {
      type: "applyCatchupMessages",
      messages: all,
    });
    const cold = coldLoad(all);
    // Durable order anchors adopt the saved result order; the YA queue echo
    // folds into the saved user row with no content-similarity matching.
    expect(afterCatchup.messages.map((m) => m.uuid)).toEqual(
      cold.messages.map((m) => m.uuid),
    );
    expect(afterCatchup.messages.every((m) => m._source === "jsonl")).toBe(
      true,
    );
    expect(toolSummary(afterCatchup.messages)).toEqual(expectedTools);
    expect(summarizeConversation(afterCatchup.messages)).toEqual(
      summarizeConversation(cold.messages),
    );
  });

  it("keeps a compaction boundary through live, catch-up and cold reload", () => {
    const beforeCompaction = [...turn1Persisted, ...turn2Persisted];
    const live = feed(coldLoad(beforeCompaction), [
      compactLive,
      ...parallelLive,
    ]);
    const boundaries = (messages: Message[]) =>
      messages.filter(
        (m) => m.type === "system" && m.subtype === "compact_boundary",
      );
    expect(boundaries(live.messages).map((m) => m.uuid)).toEqual(["c0ffee01"]);

    const all = [...beforeCompaction, compactPersisted, ...parallelPersisted];
    const afterCatchup = reduceSessionDetailState(live, {
      type: "applyCatchupMessages",
      messages: all,
    });
    const cold = coldLoad(all);
    for (const state of [live, afterCatchup, cold]) {
      expect(boundaries(state.messages)).toHaveLength(1);
      // The boundary follows turn 2's answer and precedes turn 3's prompt.
      // It joins turn 2's assistant group, so that turn's activity rollup
      // renders after it, identically on every path.
      expect(summarizeConversation(state.messages).slice(3, 7)).toEqual([
        { type: "user_prompt", content: "Run tests and summarize" },
        { type: "text", text: "All 27 tests passed." },
        { type: "system", subtype: "compact_boundary" },
        { type: "conversation_activity", activityCount: 3 },
      ]);
      expect(summarizeConversation(state.messages)[7]).toEqual({
        type: "user_prompt",
        content: "Bump the port and test",
      });
    }
    expect(afterCatchup.messages.map((m) => m.uuid)).toEqual(
      cold.messages.map((m) => m.uuid),
    );
    expect(summarizeConversation(afterCatchup.messages)).toEqual(
      summarizeConversation(cold.messages),
    );
  });

  it("adds no bubbles when the server's buffered replay follows a persisted load", () => {
    const all = [
      ...turn1Persisted,
      ...turn2Persisted,
      compactPersisted,
      ...parallelPersisted,
    ];
    const loaded = coldLoad(all);
    // Reconnect/resume: the server replays its buffer, snapshots included,
    // in live order and with live timestamps.
    const replayed = feed(loaded, [compactLive, ...parallelLive], {
      fromBufferedReplay: true,
      streamingEnabled: true,
    });
    expect(replayed.messages.map((m) => m.uuid)).toEqual(
      loaded.messages.map((m) => m.uuid),
    );
    expect(summarizeConversation(replayed.messages)).toEqual(
      summarizeConversation(loaded.messages),
    );
    // Replay rows flagged as already delivered are covered by saved IDs.
    const flagged = feed(
      loaded,
      parallelLive
        .filter((m) => !m._isStreaming)
        .map((m) => ({ ...m, isReplay: true })),
      { fromBufferedReplay: true },
    );
    expect(flagged.messages.map((m) => m.uuid)).toEqual(
      loaded.messages.map((m) => m.uuid),
    );
  });

  it("keeps per-turn thinking slots with streaming off across turns", () => {
    let state = coldLoad(turn1Persisted);
    state = feed(state, turn2LiveStream, { streamingEnabled: false });
    state = feed(state, parallelLive, { streamingEnabled: false });
    expect(state.messages.some((m) => m._isStreaming)).toBe(false);
    expect(state.messages.filter((m) => m.uuid === "pi-par-1")).toHaveLength(1);

    // With streaming off no partial thought reaches the transcript, so each
    // checkpoint offers only the newest committed thought, never a
    // streaming "current" slot paired with a "previous" one.
    const slotsAfter = (messages: Message[]) =>
      selectConversationThinkingPreviews(
        compileTranscriptProjection(
          feed(coldLoad(turn1Persisted), messages, { streamingEnabled: false })
            .messages,
        ),
      ).map((p) => ({ kind: p.kind, status: p.status, thinking: p.thinking }));
    const latest = (thinking: string) => [
      { kind: "latest", status: "complete", thinking },
    ];
    // Turn 2 mid-run: step 2's partial "Summarizing..." is withheld.
    expect(slotsAfter(turn2LiveStream.slice(0, 6))).toEqual(
      latest("Full thought for bash step"),
    );
    expect(slotsAfter(turn2LiveStream)).toEqual(
      latest("Summarizing final results"),
    );
    // Turn 3 mid-run and finished: its tool step owns the slot.
    expect(
      slotsAfter([...turn2LiveStream, ...parallelLive.slice(0, 3)]),
    ).toEqual(latest("Read and test at once"));
    expect(
      selectConversationThinkingPreviews(
        compileTranscriptProjection(state.messages),
      ).map((p) => p.thinking),
    ).toEqual(["Read and test at once"]);

    const summary = summarizeConversation(state.messages);
    expect(summary.filter((item) => item.type === "user_prompt")).toEqual([
      { type: "user_prompt", content: "Read package.json" },
      { type: "user_prompt", content: "Run tests and summarize" },
      { type: "user_prompt", content: "Bump the port and test" },
    ]);
    expect(summary.filter((item) => item.type === "text")).toEqual([
      { type: "text", text: "Turn 1 answer" },
      { type: "text", text: "All 27 tests passed." },
      { type: "text", text: "Port is 4000; 12 tests pass." },
    ]);
  });

  it("converges effort-retry notices without duplication across catch-up and cold reload", () => {
    const retryText =
      "Model rejected thinking level `high`; retrying at `medium`.";
    const retryNotice = (ts: string): Message => ({
      type: "assistant",
      uuid: "pi-custom-effort-retry-1",
      timestamp: ts,
      role: "assistant",
      message: { role: "assistant", content: retryText },
    });
    const liveStream: Message[] = [
      {
        ...piUser("ya-retry-u1", "2026-12-18T10:20:00.000Z", "Try high effort"),
        tempId: "temp-retry-1",
      },
      retryNotice("2026-12-18T10:20:01.000Z"),
      piAssistant("ya-retry-a1", "2026-12-18T10:20:03.000Z", [
        { type: "text", text: "Succeeded at medium." },
      ]),
    ];
    const persisted: Message[] = [
      piUser("pi-node-retry-u1", "2026-12-18T10:20:00.100Z", "Try high effort"),
      retryNotice("2026-12-18T10:20:01.050Z"),
      piAssistant("ya-retry-a1", "2026-12-18T10:20:03.050Z", [
        { type: "text", text: "Succeeded at medium." },
      ]),
    ];

    const live = feed(coldLoad(turn1Persisted), liveStream);
    const caughtUp = reduceSessionDetailState(live, {
      type: "applyCatchupMessages",
      messages: [...turn1Persisted, ...persisted],
    });
    const cold = coldLoad([...turn1Persisted, ...persisted]);
    expect(
      caughtUp.messages.filter((m) => m.uuid === "pi-custom-effort-retry-1"),
    ).toHaveLength(1);
    expect(
      cold.messages.filter((m) => m.uuid === "pi-custom-effort-retry-1"),
    ).toHaveLength(1);
    expect(summarizeConversation(caughtUp.messages)).toEqual(
      summarizeConversation(cold.messages),
    );
  });
});
