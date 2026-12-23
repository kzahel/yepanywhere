import { PROVIDER_SUBAGENT_STATE_LIMIT } from "@yep-anywhere/shared/provider-child-status";
import { describe, expect, it, vi } from "vitest";
import { ClaudeProviderRetentionTracker } from "../../../src/sdk/providers/claude-retention.js";
import { SubagentStates } from "../../../src/sdk/providers/subagent-states.js";
import type { SDKMessage } from "../../../src/sdk/types.js";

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
    const ids = (items: { id: string }[] | undefined) =>
      items?.map(({ id }) => id);
    return {
      onChange,
      send,
      /** Entries are task ids, with a run id as `child@run-1`. */
      level: (...tasks: string[]) =>
        send("background_tasks_changed", {
          tasks: tasks.map((task) => {
            const [task_id, run_id] = task.split("@");
            return { task_id, run_id, task_type: "local_agent" };
          }),
        }),
      result: () =>
        tracker.observeMessage({
          type: "result",
          session_id: "sess-1",
        } as SDKMessage),
      states: () =>
        Object.fromEntries(
          (tracker.getSnapshot().subagents ?? []).map((s) => [s.id, s.status]),
        ),
      background: () => ids(tracker.getSnapshot().backgroundWork),
      waits: () => ids(tracker.getSnapshot().foregroundWaits),
    };
  }
  const start = (run_id?: string, is_backgrounded = false) => ({
    task_id: "child",
    task_type: "local_agent",
    is_backgrounded,
    run_id,
  });

  it("keeps a child running while it moves to the background", () => {
    const f = follow();
    f.level();
    f.send("task_started", start("run-1"));
    expect(f.states()).toEqual({ child: "running" });
    f.send("task_updated", {
      task_id: "child",
      run_id: "run-1",
      patch: { is_backgrounded: true },
    });
    // The level that lists it has not arrived: neither record has a gap.
    expect(f.states()).toEqual({ child: "running" });
    expect(f.waits()).toEqual(["child"]);
    f.level("child@run-1");
    expect(f.states()).toEqual({ child: "running" });
    expect(f.waits()).toEqual([]);
    expect(f.background()).toEqual(["child"]);
    f.result();
    expect(f.states()).toEqual({ child: "running" });
  });

  it("publishes the outcome before the task leaves the level", () => {
    const f = follow();
    f.send("task_started", start("run-1", true));
    f.level("child@run-1");
    f.onChange.mockClear();
    f.send("task_notification", {
      task_id: "child",
      run_id: "run-1",
      status: "completed",
    });
    expect(f.states()).toEqual({ child: "completed" });
    expect(f.background()).toEqual(["child"]);
    expect(f.onChange).toHaveBeenCalledTimes(1);
    // A level that still lists the ended run does not revive it.
    f.level("child@run-1", "other@run-9");
    f.level();
    expect(f.states()).toEqual({ child: "completed" });
  });

  it("does not let an earlier run's late end stop a resumed child", () => {
    const f = follow();
    f.level();
    f.send("task_started", start("run-1"));
    f.send("task_updated", {
      task_id: "child",
      run_id: "run-1",
      patch: { status: "killed" },
    });
    expect(f.states()).toEqual({ child: "interrupted" });
    f.send("task_started", start("run-2"));
    f.send("task_notification", {
      task_id: "child",
      run_id: "run-1",
      status: "stopped",
    });
    expect(f.states()).toEqual({ child: "running" });
    expect(f.waits()).toEqual(["child"]);
    f.send("task_notification", {
      task_id: "child",
      run_id: "run-2",
      status: "failed",
    });
    expect(f.states()).toEqual({ child: "failed" });
    expect(f.waits()).toEqual([]);
  });

  it("starts a resumed run that the level announces first", () => {
    const f = follow();
    f.send("task_started", start("run-1", true));
    f.level("child@run-1");
    f.send("task_notification", {
      task_id: "child",
      run_id: "run-1",
      status: "completed",
    });
    f.level("child@run-2");
    f.send("task_updated", {
      task_id: "child",
      run_id: "run-1",
      patch: { status: "completed" },
    });
    expect(f.states()).toEqual({ child: "running" });
  });

  it("makes a child unknown when its end was never reported", () => {
    const f = follow();
    f.send("task_started", start("run-1"));
    f.result();
    expect(f.states()).toEqual({});
    f.level("child@run-2");
    f.level();
    expect(f.states()).toEqual({});
  });

  it("settles a child orphaned by a restart, but no other kind of task", () => {
    const f = follow();
    f.send("task_notification", { ...start(), status: "stopped" });
    f.send("task_notification", {
      task_id: "shell",
      task_type: "local_bash",
      status: "completed",
    });
    expect(f.states()).toEqual({ child: "interrupted" });
  });
});

describe("SubagentStates", () => {
  it("evicts ended children first and forgets what it evicts", () => {
    const states = new SubagentStates();
    states.set("running-0", "running");
    states.set("ended", "completed");
    for (let i = 1; i < PROVIDER_SUBAGENT_STATE_LIMIT; i++)
      states.set(`running-${i}`, "running");
    expect(states.status("ended")).toBeUndefined();
    expect(states.status("running-0")).toBe("running");
    states.set("one-more", "running");
    expect(states.status("running-0")).toBeUndefined();
    expect(states.snapshot()).toHaveLength(PROVIDER_SUBAGENT_STATE_LIMIT);
  });
});
