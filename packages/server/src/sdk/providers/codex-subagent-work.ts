import {
  PROVIDER_WORK_ITEM_LIMIT,
  type ProviderWorkItem,
} from "@yep-anywhere/shared";

/** How long a child may go unconfirmed before a retention read checks it. */
const SUBAGENT_RECHECK_MS = 60_000;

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
  running: boolean;
  /** Whether any turn was observed; a new thread reports idle before one. */
  turnSeen: boolean;
  turnId?: string;
  path?: string;
  /** The subagent that started it; absent for the session's own children. */
  parentId?: string;
  startedAt?: string;
  /** Moves with every status, so an older read cannot overwrite a newer one. */
  revision: number;
}

/**
 * Which of a session's Codex subagent threads are running.
 *
 * The parent's `subAgentActivity` items name the children, but they do not
 * end every one: Codex sends `completed` only for a child that succeeded and
 * `interrupted` only for an `interrupt_agent` call. A child that errors, or
 * is stopped any other way, ends only on its own thread, and a follow-up task
 * restarts a finished child without a new `started`. So the child's own
 * thread and turn notifications decide whether it runs.
 */
export class CodexSubagentWork {
  private readonly threads = new Map<string, OtherThread>();
  private checkedAt = 0;

  constructor(
    private readonly onChange: () => void,
    private readonly readThread: (threadId: string) => Promise<unknown>,
    private readonly now: () => Date,
  ) {}

  clear(): void {
    this.threads.clear();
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
    switch (method) {
      case "thread/status/changed": {
        const status = optionalString(record(params.status)?.type);
        const thread = this.thread(threadId);
        if (status === "active") this.setRunning(threadId, true);
        else if (status && (status !== "idle" || thread.turnSeen))
          this.setRunning(threadId, false);
        return;
      }
      case "turn/started":
        this.thread(threadId).turnId = optionalString(record(params.turn)?.id);
        this.setRunning(threadId, true);
        return;
      case "turn/completed":
        this.turnEnded(threadId, optionalString(record(params.turn)?.id));
        return;
      case "thread/closed":
        this.setRunning(threadId, false);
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
    const path = optionalString(item.agentPath);
    if (path) this.thread(threadId).path = path;
    switch (item.kind) {
      case "started":
        this.adopt(threadId, {
          startedAt,
          ...(reporterId !== sessionThreadId ? { parentId: reporterId } : {}),
        });
        return;
      case "completed": {
        const id = optionalString(item.id);
        this.adopt(threadId);
        this.turnEnded(
          threadId,
          id?.startsWith(COMPLETED_ACTIVITY_PREFIX)
            ? id.slice(COMPLETED_ACTIVITY_PREFIX.length)
            : undefined,
        );
        return;
      }
      case "interrupted":
        this.adopt(threadId);
        this.setRunning(threadId, false);
        return;
      case "interacted":
        // Messages a child; only the child's own turn says whether it runs.
        this.adopt(threadId);
        return;
    }
  }

  /**
   * A finished v1 agent tool call. The v1 tools name their agents only here,
   * by thread id, and report no `subAgentActivity`.
   */
  observeAgentToolCall(
    item: Record<string, unknown>,
    startedAt: string,
    sessionThreadId: string,
  ): void {
    if (item.tool === "wait" || !Array.isArray(item.receiverThreadIds)) return;
    for (const receiver of item.receiverThreadIds) {
      const threadId = optionalString(receiver);
      if (!threadId || threadId === sessionThreadId) continue;
      this.adopt(
        threadId,
        item.tool === "spawnAgent" && item.status === "completed"
          ? { startedAt }
          : undefined,
      );
      if (item.tool === "closeAgent" && item.status === "completed")
        this.setRunning(threadId, false);
    }
  }

  /** Ask Codex about each running child, for an ending YA never saw. */
  async reconcile(): Promise<void> {
    this.checkedAt = this.now().getTime();
    await Promise.all(
      this.runningThreads().map(async ([id, thread]) => {
        const { revision } = thread;
        const status = await this.readStatus(id);
        if (!status || status === "active") return;
        if (this.threads.get(id) !== thread || thread.revision !== revision)
          return;
        this.setRunning(id, false);
      }),
    );
  }

  /**
   * Reconcile on behalf of a retention read, at most once a minute. An idle
   * session's reap check reads retention, so a child whose end was lost
   * after the last turn cannot hold its session forever.
   */
  reconcileIfDue(): void {
    if (
      this.runningThreads().length > 0 &&
      this.now().getTime() - this.checkedAt >= SUBAGENT_RECHECK_MS
    ) {
      void this.reconcile();
    }
  }

  private async readStatus(threadId: string): Promise<string | undefined> {
    try {
      const response = record(await this.readThread(threadId));
      return optionalString(record(record(response?.thread)?.status)?.type);
    } catch (error) {
      // "thread not loaded": Codex no longer has the thread at all. Any other
      // failure, such as a timeout, says nothing about the child.
      return record(error)?.jsonRpcCode === -32600 ? "notLoaded" : undefined;
    }
  }

  private nameOf(threadId: string): string {
    return agentName(threadId, this.threads.get(threadId));
  }

  private runningThreads(): [string, OtherThread][] {
    return [...this.threads]
      .filter(([, thread]) => thread.subagent && thread.running)
      .slice(0, PROVIDER_WORK_ITEM_LIMIT);
  }

  private thread(threadId: string): OtherThread {
    let thread = this.threads.get(threadId);
    if (!thread) {
      thread = {
        subagent: false,
        running: false,
        turnSeen: false,
        revision: 0,
      };
      this.threads.set(threadId, thread);
    }
    return thread;
  }

  /**
   * Record that a thread is this session's subagent. `started` marks one that
   * was just launched: it is running unless its own thread already said more.
   */
  private adopt(
    threadId: string,
    started?: { startedAt: string; parentId?: string },
  ): void {
    const thread = this.thread(threadId);
    const wasListed = thread.subagent && thread.running;
    thread.subagent = true;
    if (started) {
      thread.startedAt = started.startedAt;
      thread.parentId = started.parentId;
      if (!thread.turnSeen) thread.running = true;
    }
    this.changedFrom(thread, wasListed);
  }

  private turnEnded(threadId: string, turnId: string | undefined): void {
    const current = this.threads.get(threadId)?.turnId;
    // A follow-up task may already have started the child's next turn.
    if (turnId && current && turnId !== current) return;
    this.setRunning(threadId, false);
  }

  private setRunning(threadId: string, running: boolean): void {
    const thread = this.thread(threadId);
    const wasListed = thread.subagent && thread.running;
    if (running && !thread.running) thread.startedAt = this.now().toISOString();
    thread.running = running;
    thread.turnSeen = true;
    thread.revision++;
    this.changedFrom(thread, wasListed);
  }

  private changedFrom(thread: OtherThread, wasListed: boolean): void {
    const listed = thread.subagent && thread.running;
    if (listed === wasListed) return;
    // A child that just started needs no confirmation yet.
    if (listed && this.runningThreads().length === 1)
      this.checkedAt = this.now().getTime();
    this.onChange();
  }
}

/** `/root/probe_silent` is shown as the task name the model chose. */
function agentName(threadId: string, thread: OtherThread | undefined): string {
  return thread?.path?.split("/").filter(Boolean).at(-1) ?? threadId;
}
