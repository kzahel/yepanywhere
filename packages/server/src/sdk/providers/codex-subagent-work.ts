import type { ProviderWorkItem } from "@yep-anywhere/shared";
import { registerIdleSweep } from "../../lib/processIdleSweep.js";

/** How long running children go unchecked for an ending YA never saw. */
export const SUBAGENT_CHECK_MS = 5 * 60_000;

/** Threads remembered beside the running ones; the longest settled go first. */
const REMEMBERED_THREAD_LIMIT = 64;

/** Prefix Codex puts before the child's turn id on a `completed` activity. */
const COMPLETED_ACTIVITY_PREFIX = "subagent-completed-";

export function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** A thread on the connection other than the session's own. */
interface OtherThread {
  /** An agent item of this session named the thread, so it is a subagent. */
  subagent: boolean;
  /**
   * `launched`: its parent started it, and it has not reported a turn yet.
   * `running` and `ended` are what its latest run is known to be.
   */
  state: "unseen" | "launched" | "running" | "ended";
  /** The current run's turn, once reported. */
  turnId?: string;
  endedTurnId?: string;
  path?: string;
  /** The subagent that started it; absent for the session's own children. */
  parentId?: string;
  startedAt?: string;
  /** Its parent messaged it, which may have started a turn YA did not see. */
  unconfirmed: boolean;
  /** A status request is unanswered; there is never a second one. */
  reading: boolean;
  /** Moves with all evidence, so an older answer cannot overwrite newer. */
  revision: number;
}

/**
 * Which of a session's Codex subagent threads are running.
 *
 * The parent's items name the children, but do not say how each one ends:
 * Codex sends `completed` only for a child that succeeded, possibly after a
 * follow-up task restarted it, and restarts a child without a new `started`.
 * So a child's run starts and ends by what its own thread reports. From the
 * parent only `completed` counts, and only for the run whose turn it names.
 *
 * A lost ending is found by asking Codex for the child's status at the
 * parent's turn end, and from the process-wide sweep while any child runs.
 */
export class CodexSubagentWork {
  private readonly threads = new Map<string, OtherThread>();
  private unregisterSweep: (() => void) | null = null;
  private checkedAt = 0;
  private closed = false;

  constructor(
    private readonly onChange: () => void,
    private readonly readThread: (threadId: string) => Promise<unknown>,
    private readonly now: () => Date,
  ) {}

  clear(): void {
    this.threads.clear();
    this.syncSweep();
  }

  /** Stop checking for good. */
  close(): void {
    this.closed = true;
    this.syncSweep();
  }

  running(): ProviderWorkItem[] {
    return this.runningThreads().map(([id, thread]) => ({
      id,
      kind: "subagent",
      label: agentName(id, thread),
      providerType: "subAgentActivity",
      ...(thread.startedAt ? { startedAt: thread.startedAt } : {}),
      ...(thread.parentId ? { parentId: thread.parentId } : {}),
      source: "codex:subAgentActivity",
    }));
  }

  /**
   * The agents a wait is for: its receivers when the item names them, and
   * otherwise the session's running children, any of which can end it.
   */
  waitLabel(receiverThreadIds: unknown): string | undefined {
    const receivers = Array.isArray(receiverThreadIds) ? receiverThreadIds : [];
    const names = receivers.length
      ? receivers.map((id) => this.threads.get(id)?.path && this.nameOf(id))
      : this.runningThreads()
          .filter(([, thread]) => !thread.parentId)
          .map(([id]) => this.nameOf(id));
    return names.filter(Boolean).join(", ") || undefined;
  }

  isSubagent(threadId: string): boolean {
    return this.threads.get(threadId)?.subagent === true;
  }

  /** A thread or turn notification from a thread other than the session's. */
  observeThread(
    method: string,
    threadId: string,
    params: Record<string, unknown>,
  ): void {
    const turnId = optionalString(record(params.turn)?.id);
    switch (method) {
      case "thread/status/changed": {
        const status = optionalString(record(params.status)?.type);
        if (status) this.applyStatus(threadId, status);
        return;
      }
      case "turn/started":
        this.update(threadId, (thread) => {
          this.begin(thread);
          thread.turnId = turnId;
        });
        return;
      case "turn/completed":
        this.update(threadId, (thread) => {
          if (!turnId || turnId === thread.endedTurnId) return;
          // A turn older than the current run says nothing about it.
          if (thread.turnId && turnId !== thread.turnId) return;
          this.end(threadId, thread, turnId);
        });
        return;
      case "thread/closed":
        this.applyStatus(threadId, "notLoaded");
        return;
    }
  }

  /** A `subAgentActivity` item reported by the session or a subagent of it. */
  observeActivity(
    item: Record<string, unknown>,
    startedAt: string,
    sessionThreadId: string,
    reporterId: string,
  ): void {
    const threadId = optionalString(item.agentThreadId);
    // A child messaging its parent names the session's own thread.
    if (!threadId || threadId === sessionThreadId) return;
    this.update(threadId, (thread) => {
      thread.subagent = true;
      thread.path = optionalString(item.agentPath) ?? thread.path;
      if (item.kind === "started") {
        launch(thread, startedAt, reporterId, sessionThreadId);
      } else if (item.kind === "interacted") {
        thread.unconfirmed = !isRunning(thread);
      } else if (item.kind === "completed") {
        const id = optionalString(item.id);
        const turnId = id?.startsWith(COMPLETED_ACTIVITY_PREFIX)
          ? id.slice(COMPLETED_ACTIVITY_PREFIX.length)
          : undefined;
        // Before a child reports any turn, its first is the only candidate.
        if (turnId && (thread.state === "launched" || turnId === thread.turnId))
          this.end(threadId, thread, turnId);
      }
      // `interrupted` only announces an ending the child's thread reports.
    });
  }

  /**
   * A finished v1 agent tool call of the session or a subagent of it. The v1
   * tools name their agents only here, by thread id, and report no
   * `subAgentActivity`.
   */
  observeAgentToolCall(
    item: Record<string, unknown>,
    startedAt: string,
    sessionThreadId: string,
    reporterId: string,
  ): void {
    if (item.tool === "wait" || !Array.isArray(item.receiverThreadIds)) return;
    for (const receiver of item.receiverThreadIds) {
      const threadId = optionalString(receiver);
      if (!threadId || threadId === sessionThreadId) continue;
      this.update(threadId, (thread) => {
        thread.subagent = true;
        if (item.tool === "spawnAgent") {
          if (item.status === "completed")
            launch(thread, startedAt, reporterId, sessionThreadId);
        } else if (item.tool !== "closeAgent") {
          thread.unconfirmed = !isRunning(thread);
        }
      });
    }
  }

  /**
   * Ask Codex about each running child, for an ending YA never saw, and once
   * about each settled child its parent has messaged since, for a start.
   */
  reconcile(): void {
    this.checkedAt = this.now().getTime();
    for (const [id, thread] of this.threads) {
      if (thread.subagent && (isRunning(thread) || thread.unconfirmed))
        void this.check(id, thread);
    }
  }

  private async check(threadId: string, thread: OtherThread): Promise<void> {
    if (thread.reading) return;
    thread.reading = true;
    const { revision } = thread;
    const status = await this.readStatus(threadId);
    thread.reading = false;
    if (!status || this.threads.get(threadId) !== thread) return;
    if (thread.revision !== revision) return;
    thread.unconfirmed = false;
    if (status === "active" || isRunning(thread))
      this.applyStatus(threadId, status);
  }

  private async readStatus(threadId: string): Promise<string | undefined> {
    try {
      const response = record(await this.readThread(threadId));
      return optionalString(record(record(response?.thread)?.status)?.type);
    } catch (error) {
      // "thread not loaded": Codex no longer has the thread at all. Any other
      // failure says nothing about the child.
      return record(error)?.jsonRpcCode === -32600 ? "notLoaded" : undefined;
    }
  }

  private applyStatus(threadId: string, status: string): void {
    this.update(threadId, (thread) => {
      if (status === "active") this.begin(thread);
      else if (status !== "idle" || !this.awaitsFirstTurn(thread))
        this.end(threadId, thread);
    });
  }

  /**
   * A new thread is idle until its first turn starts. One that still is after
   * a full check interval has lost its turn's notifications instead.
   */
  private awaitsFirstTurn(thread: OtherThread): boolean {
    if (thread.state === "unseen") return true;
    return (
      thread.state === "launched" &&
      this.now().getTime() - Date.parse(thread.startedAt ?? "") <
        SUBAGENT_CHECK_MS
    );
  }

  private begin(thread: OtherThread): void {
    if (!isRunning(thread)) thread.startedAt = this.now().toISOString();
    thread.state = "running";
    thread.unconfirmed = false;
  }

  private end(
    threadId: string,
    thread: OtherThread,
    turnId = thread.turnId,
  ): void {
    thread.state = "ended";
    thread.endedTurnId = turnId ?? thread.endedTurnId;
    thread.turnId = undefined;
    // Keep the map ordered by how recently each thread settled.
    this.threads.delete(threadId);
    this.threads.set(threadId, thread);
  }

  private nameOf(threadId: string): string {
    return agentName(threadId, this.threads.get(threadId));
  }

  private runningThreads(): [string, OtherThread][] {
    return [...this.threads].filter(
      ([, thread]) => thread.subagent && isRunning(thread),
    );
  }

  /** Apply evidence about a thread and publish a change it makes. */
  private update(threadId: string, apply: (thread: OtherThread) => void): void {
    const thread = this.threads.get(threadId) ?? this.remember(threadId);
    const wasListed = thread.subagent && isRunning(thread);
    thread.revision++;
    apply(thread);
    if (wasListed === (thread.subagent && isRunning(thread))) return;
    this.syncSweep();
    this.onChange();
  }

  private remember(threadId: string): OtherThread {
    const settled = [...this.threads].filter(
      ([, thread]) =>
        !(thread.subagent && (thread.unconfirmed || isRunning(thread))),
    );
    for (const [id] of settled.slice(0, -(REMEMBERED_THREAD_LIMIT - 1)))
      this.threads.delete(id);
    const thread: OtherThread = {
      subagent: false,
      state: "unseen",
      unconfirmed: false,
      reading: false,
      revision: 0,
    };
    this.threads.set(threadId, thread);
    return thread;
  }

  /** Joins the process-wide sweep exactly while a child retains the session. */
  private syncSweep(): void {
    const needed = !this.closed && this.runningThreads().length > 0;
    if (needed && !this.unregisterSweep) {
      this.checkedAt = this.now().getTime();
      this.unregisterSweep = registerIdleSweep(() => {
        if (this.now().getTime() - this.checkedAt >= SUBAGENT_CHECK_MS)
          this.reconcile();
      });
    } else if (!needed && this.unregisterSweep) {
      this.unregisterSweep();
      this.unregisterSweep = null;
    }
  }
}

function isRunning({ state }: Pick<OtherThread, "state">): boolean {
  return state === "launched" || state === "running";
}

/** A parent started the thread, unless the thread already said more. */
function launch(
  thread: OtherThread,
  startedAt: string,
  reporterId: string,
  sessionThreadId: string,
): void {
  thread.startedAt = startedAt;
  if (reporterId !== sessionThreadId) thread.parentId = reporterId;
  if (thread.state === "unseen") thread.state = "launched";
}

/** `/root/probe_silent` is shown as the task name the model chose. */
function agentName(threadId: string, thread: OtherThread | undefined): string {
  return thread?.path?.split("/").filter(Boolean).at(-1) ?? threadId;
}
