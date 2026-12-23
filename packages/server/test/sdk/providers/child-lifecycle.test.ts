import type { ProviderSubagentState } from "@yep-anywhere/shared/provider-child-status";
import { describe, expect, it, vi } from "vitest";
import { ClaudeProviderRetentionTracker } from "../../../src/sdk/providers/claude-retention.js";
import { CodexChildLifecycle } from "../../../src/sdk/providers/codex-child-lifecycle.js";
import type { SDKMessage } from "../../../src/sdk/types.js";

function statuses(states: ProviderSubagentState[] | undefined) {
  return states && Object.fromEntries(states.map((s) => [s.id, s.status]));
}

describe("Codex child lifecycle", () => {
  const ROOT = "root-thread";
  function follow() {
    const lifecycle = new CodexChildLifecycle();
    const turn = (threadId: string, status?: string) =>
      lifecycle.observe(
        {
          method: status ? "turn/completed" : "turn/started",
          params: {
            threadId,
            turn: { id: `${threadId}-turn`, status: status ?? "inProgress" },
          },
        },
        ROOT,
      );
    const activity = (kind: string, agentThreadId: string) =>
      lifecycle.observe(
        {
          method: "item/started",
          params: {
            threadId: ROOT,
            item: {
              type: "subAgentActivity",
              id: `call-${kind}`,
              kind,
              agentThreadId,
              agentPath: "/root/probe",
            },
          },
        },
        ROOT,
      );
    return { lifecycle, turn, activity, now: () => lifecycle.snapshot() };
  }

  it("reports nothing before this app-server's first root turn", () => {
    const { turn, now } = follow();
    expect(now()).toBeUndefined();
    expect(turn(ROOT)).toBe(true);
    expect(now()).toEqual([]);
    expect(turn(ROOT)).toBe(false);
  });

  it("settles a failed child, which reports no activity to its parent", () => {
    const { turn, activity, now } = follow();
    turn(ROOT);
    activity("started", "child");
    turn("child");
    expect(statuses(now())).toEqual({ child: "running" });
    turn("child", "failed");
    expect(statuses(now())).toEqual({ child: "failed" });
  });

  it("follows a finished child through more work and its late activity", () => {
    const { turn, activity, now } = follow();
    turn(ROOT);
    turn("child");
    turn("child", "completed");
    activity("interacted", "child");
    turn("child");
    // The first run's `completed` activity can arrive after the new turn.
    activity("completed", "child");
    expect(statuses(now())).toEqual({ child: "running" });
    turn("child", "interrupted");
    expect(statuses(now())).toEqual({ child: "interrupted" });
  });

  it("uses activity alone when the child's turns are not on the connection", () => {
    const { turn, activity, now } = follow();
    turn(ROOT);
    activity("started", "child");
    activity("completed", "child");
    // Closing a finished child does not change how it ended.
    activity("interrupted", "child");
    expect(statuses(now())).toEqual({ child: "completed" });
  });

  it("drops running children with their app-server and keeps outcomes", () => {
    const { lifecycle, turn, now } = follow();
    turn(ROOT);
    turn("done");
    turn("done", "completed");
    turn("lost");
    lifecycle.reset();
    expect(statuses(now())).toEqual({ done: "completed" });
  });
});

describe("Claude child lifecycle", () => {
  function follow() {
    const onChange = vi.fn();
    const tracker = new ClaudeProviderRetentionTracker(onChange);
    const send = (subtype: string, fields: Record<string, unknown> = {}) =>
      tracker.observeMessage({
        type: "system",
        subtype,
        session_id: "sess-1",
        ...fields,
      } as SDKMessage);
    const level = (...ids: string[]) =>
      send("background_tasks_changed", {
        tasks: ids.map((task_id) => ({ task_id, task_type: "local_agent" })),
      });
    return {
      onChange,
      send,
      level,
      now: () => statuses(tracker.getSnapshot().subagents),
      work: () => tracker.getSnapshot().backgroundWork?.map(({ id }) => id),
    };
  }
  const child = { task_id: "child", task_type: "local_agent" };

  it("reports lifecycle only from a CLI version known to send it", () => {
    const old = follow();
    old.send("init", { claude_code_version: "2.1.100" });
    expect(old.now()).toBeUndefined();
    const current = follow();
    current.send("init", { claude_code_version: "2.1.296" });
    expect(current.now()).toEqual({});
    expect(current.onChange).toHaveBeenCalledTimes(1);
  });

  it("records the outcome before the task leaves the background level", () => {
    const { send, level, now, work, onChange } = follow();
    send("init", { claude_code_version: "2.1.300" });
    send("task_started", { ...child, is_backgrounded: true });
    level("child");
    expect(now()).toEqual({});
    expect(work()).toEqual(["child"]);
    onChange.mockClear();
    send("task_notification", { task_id: "child", status: "completed" });
    expect(now()).toEqual({ child: "completed" });
    expect(work()).toEqual(["child"]);
    expect(onChange).toHaveBeenCalledTimes(1);
    level();
    expect(work()).toEqual([]);
    expect(now()).toEqual({ child: "completed" });
  });

  it("clears the outcome of a resumed child and ignores its earlier run", () => {
    const { send, level, now } = follow();
    send("task_started", { ...child, run_id: "run-1" });
    send("task_notification", { task_id: "child", status: "stopped" });
    expect(now()).toEqual({ child: "interrupted" });
    // The level can announce the new run before its `task_started`.
    level("child");
    expect(now()).toEqual({});
    send("task_started", { ...child, run_id: "run-2" });
    send("task_updated", {
      task_id: "child",
      run_id: "run-1",
      patch: { status: "killed" },
    });
    expect(now()).toEqual({});
    send("task_updated", {
      task_id: "child",
      run_id: "run-2",
      patch: { status: "failed" },
    });
    expect(now()).toEqual({ child: "failed" });
  });

  it("settles a child orphaned by a restart, but no other kind of task", () => {
    const { send, now } = follow();
    send("task_notification", { ...child, status: "stopped" });
    send("task_notification", {
      task_id: "shell",
      task_type: "local_bash",
      status: "completed",
    });
    expect(now()).toEqual({ child: "interrupted" });
  });
});
