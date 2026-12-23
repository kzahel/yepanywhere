import type {
  ClaudeSessionEntry,
  CodexSessionEntry,
} from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import { claudeChildTranscriptStatus } from "../../src/sessions/claude-child-status.js";
import {
  codexChildName,
  codexChildTranscriptStatus,
  ownCodexChildEntries,
} from "../../src/sessions/codex-child-transcript.js";

describe("claudeChildTranscriptStatus", () => {
  const row = (type: string, content?: unknown, stop_reason?: string) =>
    ({
      type,
      message: { role: type, content, stop_reason },
    }) as unknown as ClaudeSessionEntry;
  const prompt = row("user", "Do the task");
  const text = [{ type: "text", text: "Done" }];

  it("completes on the final message's text, not its thinking row", () => {
    // Every content block is its own row with the message's stop_reason.
    const thinking = row("assistant", [{ type: "thinking" }], "end_turn");
    expect(claudeChildTranscriptStatus([prompt, thinking])).toBe("running");
    expect(
      claudeChildTranscriptStatus([
        prompt,
        thinking,
        row("assistant", text, "end_turn"),
        row("attachment"),
      ]),
    ).toBe("completed");
  });

  it("is unfinished at a tool call, a tool result or interim text", () => {
    const call = row("assistant", [{ type: "tool_use" }], "tool_use");
    const result = row("user", [{ type: "tool_result", content: "ok" }]);
    for (const last of [call, result, row("assistant", text, "tool_use")])
      expect(claudeChildTranscriptStatus([prompt, last])).toBe("running");
    expect(claudeChildTranscriptStatus([])).toBe("pending");
  });

  it("reads an API error as failed and a user stop as interrupted", () => {
    const error = {
      ...row("assistant", text, "stop_sequence"),
      isApiErrorMessage: true,
    } as ClaudeSessionEntry;
    expect(claudeChildTranscriptStatus([prompt, error])).toBe("failed");
    expect(
      claudeChildTranscriptStatus([
        prompt,
        row("user", [{ type: "text", text: "[Request interrupted by user]" }]),
      ]),
    ).toBe("interrupted");
  });
});

describe("Codex child rollout", () => {
  // UUIDv7: ids sort in creation order.
  const id = (n: number) => `019b4b00-000${n}-7000-8000-000000000000`;
  const PARENT = id(1);
  const PARENT_TURN = id(2);
  const CHILD = id(3);
  const OWN_TURN = id(4);
  const NEXT_TURN = id(5);
  const entry = (type: string, payload: object) =>
    ({ type, payload }) as unknown as CodexSessionEntry;
  const meta = (thread: string) => entry("session_meta", { id: thread });
  const event = (type: string, turn_id: string, extra = {}) =>
    entry("event_msg", { type, turn_id, ...extra });
  const message = entry("response_item", {
    type: "message",
    role: "assistant",
    content: [],
  });
  const settings = entry("event_msg", { type: "thread_settings_applied" });
  const numbered = (entries: CodexSessionEntry[]) =>
    entries.map((e, ordinal) => ({ ...e, ordinal }));

  const inherited = [
    meta(PARENT),
    event("task_started", PARENT_TURN),
    message,
    event("turn_aborted", PARENT_TURN, { reason: "interrupted" }),
  ];
  const own = [
    settings,
    event("task_started", OWN_TURN),
    message,
    event("task_complete", OWN_TURN),
  ];
  const forked = [meta(CHILD), ...inherited, ...own];

  it("cuts the copied parent history at the native boundary", () => {
    const entries = numbered(forked);
    expect(
      ownCodexChildEntries(entries, { id: CHILD, historyStartOrdinal: 5 }),
    ).toEqual([entries[0], ...entries.slice(5)]);
  });

  it("falls back to turn age, keeping every record that may be its own", () => {
    expect(ownCodexChildEntries(forked, { id: CHILD })).toEqual([
      forked[0],
      ...own,
    ]);
  });

  it("does not read the parent's aborted turn as the child's", () => {
    const starting = [meta(CHILD), ...inherited];
    expect(
      codexChildTranscriptStatus(ownCodexChildEntries(starting, { id: CHILD })),
    ).toBe("pending");
  });

  it("shows everything without inherited history or a provable boundary", () => {
    const fresh = [meta(CHILD), ...own];
    expect(ownCodexChildEntries(fresh, { id: CHILD })).toBe(fresh);
    // A boundary is named, but the records carry no ordinals to find it by.
    expect(
      ownCodexChildEntries(forked, { id: CHILD, historyStartOrdinal: 5 }),
    ).toBe(forked);
    // Not UUIDv7: ids say nothing about age.
    const legacy = [meta("child"), ...inherited, ...own];
    expect(ownCodexChildEntries(legacy, { id: "child" })).toBe(legacy);
  });

  it("takes the status of the latest turn", () => {
    const next = event("task_started", NEXT_TURN);
    expect(codexChildTranscriptStatus(own)).toBe("completed");
    expect(codexChildTranscriptStatus([...own, next])).toBe("running");
    expect(
      codexChildTranscriptStatus([
        ...own,
        next,
        event("task_complete", NEXT_TURN, { error: { message: "limit" } }),
      ]),
    ).toBe("failed");
    expect(
      codexChildTranscriptStatus([
        ...own,
        next,
        event("turn_aborted", NEXT_TURN, { reason: "interrupted" }),
      ]),
    ).toBe("interrupted");
  });

  it("names a child by its task, then nickname, then role", () => {
    const agentNickname = "Parfit";
    const agentRole = "reviewer";
    expect(
      codexChildName({
        agentPath: "/root/probe_silent",
        agentNickname,
        agentRole,
      }),
    ).toBe("probe_silent");
    expect(codexChildName({ agentPath: "/", agentNickname, agentRole })).toBe(
      agentNickname,
    );
    expect(codexChildName({ agentRole })).toBe(agentRole);
  });
});
