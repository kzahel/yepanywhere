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
  const entry = (type: string, payload: object) =>
    ({ type, payload }) as unknown as CodexSessionEntry;
  const meta = (id: string, start?: number) =>
    entry("session_meta", { id, subagent_history_start_ordinal: start });
  const event = (type: string, turn_id: string, extra = {}) =>
    entry("event_msg", { type, turn_id, ...extra });
  const message = entry("response_item", {
    type: "message",
    role: "assistant",
    content: [],
  });
  const numbered = (entries: CodexSessionEntry[]) =>
    entries.map((e, ordinal) => ({ ...e, ordinal }));

  const inherited = [
    meta("parent"),
    event("task_started", "parent-turn"),
    message,
    event("turn_aborted", "parent-turn", { reason: "interrupted" }),
  ];
  const own = [
    entry("event_msg", { type: "thread_settings_applied" }),
    event("task_started", "own-turn"),
    message,
    event("task_complete", "own-turn"),
  ];

  it("cuts the copied parent history at the native boundary", () => {
    const entries = numbered([meta("child", 5), ...inherited, ...own]);
    expect(ownCodexChildEntries(entries, "child")).toEqual([
      entries[0],
      ...entries.slice(5),
    ]);
    // Nothing of its own yet: the parent's aborted turn is not the child's.
    expect(
      codexChildTranscriptStatus(
        ownCodexChildEntries(entries.slice(0, 5), "child"),
      ),
    ).toBe("pending");
  });

  it("shows everything without a native boundary it can apply", () => {
    for (const entries of [
      numbered([meta("child"), ...inherited, ...own]),
      // Records carry no ordinals to find the boundary by.
      [meta("child", 5), ...inherited, ...own],
      // The leading header is another thread's.
      numbered([meta("parent", 5), ...own]),
    ])
      expect(ownCodexChildEntries(entries, "child")).toBe(entries);
  });

  it("takes the status of the latest turn", () => {
    const next = event("task_started", "next-turn");
    expect(codexChildTranscriptStatus(own)).toBe("completed");
    expect(codexChildTranscriptStatus([...own, next])).toBe("running");
    expect(
      codexChildTranscriptStatus([
        ...own,
        next,
        event("task_complete", "next-turn", { error: { message: "limit" } }),
      ]),
    ).toBe("failed");
    expect(
      codexChildTranscriptStatus([
        ...own,
        next,
        event("turn_aborted", "next-turn", { reason: "interrupted" }),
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
