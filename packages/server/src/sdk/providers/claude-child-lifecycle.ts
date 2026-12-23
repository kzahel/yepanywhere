import type { ProviderChildStatus } from "@yep-anywhere/shared/provider-child-status";
import type { SDKMessage } from "../types.js";
import { compareSemver, normalizeSemver } from "./codex-model-catalog.js";
import { SubagentStates } from "./subagent-states.js";

/** Oldest CLI verified to report every subagent's start, level and end. */
const LIFECYCLE_CLI_VERSION = "2.1.296";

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
 * How Claude's subagent tasks ended. A `local_agent` task id is the child's
 * transcript id. Running children are already on the tracker's work lists,
 * so only outcomes are kept here; a new run of the same task clears its
 * earlier one.
 */
export class ClaudeChildLifecycle {
  private readonly states: SubagentStates;
  // Task id to its latest known run id. Bounded by KNOWN_SUBAGENT_LIMIT,
  // oldest first; a forgotten task ends without a recorded outcome.
  private readonly runs = new Map<string, string | undefined>();
  private level = new Set<string>();

  constructor(now?: () => Date) {
    this.states = new SubagentStates(now);
  }

  snapshot() {
    return this.states.snapshot();
  }

  /** Returns whether the snapshot changed. */
  observe(message: SDKMessage): boolean {
    if (message.type !== "system") return false;
    const taskId = text(message.task_id);
    switch (message.subtype) {
      case "init": {
        const version = normalizeSemver(text(message.claude_code_version));
        return (
          version !== null &&
          compareSemver(version, LIFECYCLE_CLI_VERSION) >= 0 &&
          this.states.markReporting()
        );
      }
      case "task_started":
        return taskId && message.task_type === "local_agent"
          ? this.started(taskId, text(message.run_id))
          : false;
      case "background_tasks_changed":
        return this.levelChanged(message.tasks);
      case "task_updated":
        return taskId
          ? this.ended(
              taskId,
              (message.patch as { status?: unknown } | undefined)?.status,
              text(message.run_id),
            )
          : false;
      case "task_notification":
        // A resumed process closes a child it did not start, and says its type.
        if (
          taskId &&
          message.task_type === "local_agent" &&
          !this.runs.has(taskId)
        )
          this.remember(taskId, text(message.run_id));
        return taskId
          ? this.ended(taskId, message.status, text(message.run_id))
          : false;
      default:
        return false;
    }
  }

  private started(taskId: string, runId: string | undefined): boolean {
    this.remember(taskId, runId);
    return this.states.forget(taskId);
  }

  /** The level can announce a resumed child before its `task_started`. */
  private levelChanged(tasks: unknown): boolean {
    if (!Array.isArray(tasks)) return false;
    const previous = this.level;
    this.level = new Set();
    let changed = false;
    for (const task of tasks) {
      const id = text(task?.task_id);
      if (!id || task.task_type !== "local_agent") continue;
      this.level.add(id);
      if (!previous.has(id))
        changed = this.started(id, text(task.run_id)) || changed;
    }
    return changed;
  }

  private ended(
    taskId: string,
    status: unknown,
    runId: string | undefined,
  ): boolean {
    const outcome =
      typeof status === "string" ? TASK_OUTCOMES[status] : undefined;
    if (!outcome || !this.runs.has(taskId)) return false;
    const current = this.runs.get(taskId);
    // Run ids sort in the order the runs opened: this frame is late.
    if (runId && current && runId < current) return false;
    return this.states.set(taskId, outcome);
  }

  private remember(taskId: string, runId: string | undefined): void {
    this.runs.delete(taskId);
    if (this.runs.size >= KNOWN_SUBAGENT_LIMIT) {
      const [oldest] = this.runs.keys();
      this.runs.delete(oldest!);
    }
    this.runs.set(taskId, runId);
  }
}
