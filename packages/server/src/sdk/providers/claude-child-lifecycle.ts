import type { ProviderChildStatus } from "@yep-anywhere/shared/provider-child-status";
import type { SDKMessage } from "../types.js";
import { SubagentStates } from "./subagent-states.js";

const TASK_OUTCOMES: Readonly<Record<string, ProviderChildStatus>> = {
  completed: "completed",
  failed: "failed",
  killed: "interrupted",
  stopped: "interrupted",
};

/** Subagent tasks remembered so their later, untyped frames are recognized. */
const KNOWN_SUBAGENT_LIMIT = 256;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * State of Claude's subagent tasks. A `local_agent` task id is the child's
 * transcript id. A child runs from its launch or resume until its current run
 * reports an end; moving to the background is not an end. `running` rests on
 * the work Claude lists: a child that a result, Stop hook or background level
 * shows to be gone without a reported end is unknown. Run ids sort in the
 * order the runs opened, so a frame naming an earlier run is late.
 */
export class ClaudeChildLifecycle {
  private readonly states = new SubagentStates();
  // Task id to its latest known run id. Bounded by KNOWN_SUBAGENT_LIMIT,
  // oldest first; a forgotten task's end leaves it unknown.
  private readonly runs = new Map<string, string | undefined>();
  private level = new Set<string>();
  // Children that block their caller, which no background list names.
  private readonly foreground = new Set<string>();
  // Children sent to the background that no list has had to name yet.
  private readonly handedOff = new Set<string>();

  /** `isBackgroundWork`: whether the work lists name the task. */
  constructor(private readonly isBackgroundWork: (id: string) => boolean) {}

  snapshot() {
    return this.states.snapshot();
  }

  /** Whether a task frame belongs to an earlier run of a subagent. */
  isLate(message: SDKMessage): boolean {
    const taskId = message.type === "system" && text(message.task_id);
    return !!taskId && this.isEarlierRun(taskId, text(message.run_id));
  }

  /** Observe a frame that is not late. Returns whether the snapshot changed. */
  observe(message: SDKMessage): boolean {
    if (message.type === "result") {
      const changed = this.dropRunning(
        (id) => this.handedOff.has(id) || this.isBackgroundWork(id),
      );
      this.foreground.clear();
      this.handedOff.clear();
      return changed;
    }
    if (message.type !== "system") return false;
    const taskId = text(message.task_id);
    switch (message.subtype) {
      case "task_started":
        if (!taskId || message.task_type !== "local_agent") return false;
        if (message.is_backgrounded === false) this.foreground.add(taskId);
        else this.handOff(taskId);
        return this.running(taskId, text(message.run_id));
      case "background_tasks_changed":
        return this.levelChanged(message.tasks);
      case "task_updated": {
        const patch = message.patch as
          | { status?: unknown; is_backgrounded?: unknown }
          | undefined;
        if (taskId && patch?.is_backgrounded === true) this.handOff(taskId);
        return taskId ? this.ended(taskId, patch?.status) : false;
      }
      case "task_notification":
        // A resumed process closes a child it did not start, and says its type.
        if (taskId && message.task_type === "local_agent")
          this.remember(taskId, text(message.run_id));
        return taskId ? this.ended(taskId, message.status) : false;
      default:
        return false;
    }
  }

  /** The main turn is ending; `ids` are the background tasks it leaves. */
  observeStopHook(ids: ReadonlySet<string>): boolean {
    this.foreground.clear();
    return this.dropRunning((id) => ids.has(id));
  }

  private handOff(taskId: string): void {
    this.foreground.delete(taskId);
    if (!this.level.has(taskId)) this.handedOff.add(taskId);
  }

  private isEarlierRun(taskId: string, runId: string | undefined): boolean {
    const current = this.runs.get(taskId);
    return !!runId && !!current && runId < current;
  }

  private running(taskId: string, runId: string | undefined): boolean {
    this.remember(taskId, runId);
    return this.states.set(taskId, "running");
  }

  /**
   * The level lists live background tasks, so it starts a child it newly
   * names and can announce a resumed run before its `task_started`.
   */
  private levelChanged(tasks: unknown): boolean {
    if (!Array.isArray(tasks)) return false;
    const previous = this.level;
    this.level = new Set();
    let changed = false;
    for (const task of tasks) {
      const id = text(task?.task_id);
      if (!id || task.task_type !== "local_agent" || task.ambient === true)
        continue;
      const runId = text(task.run_id);
      if (this.isEarlierRun(id, runId)) continue;
      this.level.add(id);
      this.foreground.delete(id);
      const newRun = runId ? runId !== this.runs.get(id) : !previous.has(id);
      if (newRun || !this.states.status(id))
        changed = this.running(id, runId) || changed;
    }
    this.handedOff.clear();
    return (
      this.dropRunning((id) => this.level.has(id) || this.foreground.has(id)) ||
      changed
    );
  }

  /** Forget every running child that nothing accounts for any more. */
  private dropRunning(isListed: (id: string) => boolean): boolean {
    let changed = false;
    for (const { id, status } of this.states.snapshot() ?? []) {
      if (status !== "running" || isListed(id)) continue;
      this.foreground.delete(id);
      this.handedOff.delete(id);
      changed = this.states.forget(id) || changed;
    }
    return changed;
  }

  private ended(taskId: string, status: unknown): boolean {
    const outcome =
      typeof status === "string" ? TASK_OUTCOMES[status] : undefined;
    if (!outcome || !this.runs.has(taskId)) return false;
    this.foreground.delete(taskId);
    this.handedOff.delete(taskId);
    return this.states.set(taskId, outcome);
  }

  private remember(taskId: string, runId: string | undefined): void {
    const known = runId ?? this.runs.get(taskId);
    this.runs.delete(taskId);
    if (this.runs.size >= KNOWN_SUBAGENT_LIMIT) {
      const [oldest] = this.runs.keys();
      this.runs.delete(oldest!);
    }
    this.runs.set(taskId, known);
  }
}
