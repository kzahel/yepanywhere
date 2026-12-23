import type { ProviderChildStatus } from "@yep-anywhere/shared/provider-child-status";
import { SubagentStates } from "./subagent-states.js";

type Fields = Record<string, unknown>;

function record(value: unknown): Fields | undefined {
  return value && typeof value === "object" ? (value as Fields) : undefined;
}

function turnOutcome(status: unknown): ProviderChildStatus | undefined {
  return status === "completed" ||
    status === "failed" ||
    status === "interrupted"
    ? status
    : undefined;
}

const TURN_THREAD_LIMIT = 256;

/**
 * Follows the child threads that share a session's app-server connection.
 *
 * A child's own turn frames are the authority: Codex reports a failed child
 * through them alone, and a finished child that is given more work starts a
 * new turn without another `started` activity. The parent's
 * `subAgentActivity` items cover children whose turns are not on the
 * connection; they can trail those frames, so they never override them.
 */
export class CodexChildLifecycle {
  private readonly states: SubagentStates;
  // Threads whose turn frames were seen. Bounded by TURN_THREAD_LIMIT;
  // a forgotten thread only regains the activity fallback.
  private readonly turnThreads = new Set<string>();

  constructor(now?: () => Date) {
    this.states = new SubagentStates(now);
  }

  snapshot() {
    return this.states.snapshot();
  }

  /** The app-server was replaced; its children died with it. */
  reset(): void {
    this.states.forgetRunning();
    this.turnThreads.clear();
  }

  /** Returns whether the snapshot changed. */
  observe(
    notification: { method: string; params?: unknown },
    rootThreadId: string,
  ): boolean {
    const params = record(notification.params);
    const threadId = params?.threadId;
    if (!params || !rootThreadId || typeof threadId !== "string" || !threadId)
      return false;
    if (threadId !== rootThreadId)
      return this.observeChild(notification.method, threadId, params);
    if (notification.method === "turn/started")
      return this.states.markReporting();
    const item = record(params.item);
    return notification.method === "item/started" &&
      item?.type === "subAgentActivity"
      ? this.observeActivity(item)
      : false;
  }

  private observeChild(
    method: string,
    threadId: string,
    params: Fields,
  ): boolean {
    if (method === "turn/started") {
      this.rememberTurns(threadId);
      return this.states.set(threadId, "running");
    }
    if (method === "turn/completed") {
      this.rememberTurns(threadId);
      const outcome = turnOutcome(record(params.turn)?.status);
      return outcome
        ? this.states.set(threadId, outcome)
        : this.states.forget(threadId);
    }
    return (
      method === "thread/closed" &&
      this.states.status(threadId) === "running" &&
      this.states.forget(threadId)
    );
  }

  private observeActivity(item: Fields): boolean {
    const id = item.agentThreadId;
    if (typeof id !== "string" || !id || this.turnThreads.has(id)) return false;
    if (item.kind === "started") return this.states.set(id, "running");
    const outcome = turnOutcome(item.kind);
    // Interrupting a child that already finished does not change its outcome.
    const current = this.states.status(id);
    return outcome && (current ?? "running") === "running"
      ? this.states.set(id, outcome)
      : false;
  }

  private rememberTurns(threadId: string): void {
    this.turnThreads.delete(threadId);
    if (this.turnThreads.size >= TURN_THREAD_LIMIT) {
      const [oldest] = this.turnThreads;
      this.turnThreads.delete(oldest!);
    }
    this.turnThreads.add(threadId);
  }
}
