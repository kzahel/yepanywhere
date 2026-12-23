import type { ProviderWorkItem } from "@yep-anywhere/shared";
import {
  PROVIDER_SUBAGENT_STATE_LIMIT,
  type ProviderSubagentState,
} from "@yep-anywhere/shared/provider-child-status";
import { registerIdleSweep } from "../../lib/processIdleSweep.js";
import {
  advanceRun,
  isRunning,
  NO_RUN,
  type RunOutcome,
  type SubagentRun,
  type SubagentRunEvent,
} from "./codex-subagent-run.js";

/** How long running children go unchecked for an ending YA never saw. */
export const SUBAGENT_CHECK_MS = 5 * 60_000;

/** Threads remembered beside the running ones; the longest settled go first. */
const REMEMBERED_THREAD_LIMIT = 64;

/** Prefix Codex puts before the child's turn id on a `completed` activity. */
const COMPLETED_ACTIVITY_PREFIX = "subagent-completed-";

const TURN_OUTCOMES: Readonly<Record<string, RunOutcome>> = {
  completed: "completed",
  failed: "failed",
  interrupted: "interrupted",
};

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
  run: SubagentRun;
  path?: string;
  /** The subagent that started it; absent for the session's own children. */
  parentId?: string;
  startedAt?: string;
  /** Its parent messaged it, which may have started a run YA did not see. */
  unconfirmed: boolean;
  /** A status request is unanswered; there is never a second one. */
  reading: boolean;
  /** Moves with all evidence, so an older answer cannot overwrite newer. */
  revision: number;
}

/**
 * Which of a session's Codex subagent threads are running, and how the others
 * ended. It is the only source of a Codex child's live status: retention, the
 * work items and the subagent states all read the same per-thread state.
 *
 * The parent's items name the children, but do not say how each one ends:
 * Codex sends `completed` only for a child that succeeded, possibly after a
 * follow-up task restarted it, and restarts a child without a new `started`.
 * So a child's run starts and ends by what its own thread reports. From the
 * parent only `completed` counts, and only for the run whose turn it names.
 * `codex-subagent-run.ts` decides what each frame means for a run.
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

  /** The app-server is gone, and every child that still ran with it. */
  stopAll(): void {
    for (const [id, thread] of [...this.threads]) {
      if (!thread.subagent) {
        this.threads.delete(id);
        continue;
      }
      // A new object, so that no unanswered request can touch it.
      this.threads.set(id, {
        ...thread,
        run: advanceRun(thread.run, { type: "stopped" }),
        unconfirmed: false,
        reading: false,
      });
    }
    this.syncSweep();
  }

  /** The session ended: stop checking, and let no late answer change it. */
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

  /** Running children, then the latest ended ones, up to the shared limit. */
  states(): ProviderSubagentState[] | undefined {
    const running: ProviderSubagentState[] = [];
    const ended: ProviderSubagentState[] = [];
    for (const [id, thread] of this.threads) {
      const status = statusOf(thread);
      if (status) (status === "running" ? running : ended).push({ id, status });
    }
    const states = [...running, ...ended.reverse()];
    return states.length
      ? states.slice(0, PROVIDER_SUBAGENT_STATE_LIMIT)
      : undefined;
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
    const event = threadEvent(method, params);
    if (event) this.update(threadId, (thread) => this.advance(thread, event));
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
        this.launch(thread, startedAt, reporterId, sessionThreadId);
      } else if (item.kind === "interacted") {
        thread.unconfirmed = !isRunning(thread.run);
      } else if (item.kind === "completed") {
        const id = optionalString(item.id);
        if (id?.startsWith(COMPLETED_ACTIVITY_PREFIX))
          this.advance(thread, {
            type: "turnEnded",
            turnId: id.slice(COMPLETED_ACTIVITY_PREFIX.length),
            outcome: "completed",
          });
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
            this.launch(thread, startedAt, reporterId, sessionThreadId);
        } else if (item.tool !== "closeAgent") {
          thread.unconfirmed = !isRunning(thread.run);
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
      if (thread.subagent && (isRunning(thread.run) || thread.unconfirmed))
        void this.check(id, thread);
    }
  }

  private async check(threadId: string, thread: OtherThread): Promise<void> {
    if (thread.reading) return;
    thread.reading = true;
    thread.unconfirmed = false;
    const { revision } = thread;
    const status = await this.readStatus(threadId);
    thread.reading = false;
    if (!status || this.closed || this.threads.get(threadId) !== thread) return;
    if (thread.revision !== revision) return;
    // An answer only says whether the child runs, not how it stopped.
    if (status === "idle" && this.mayAwaitFirstTurn(thread)) return;
    this.update(threadId, () =>
      this.advance(thread, {
        type: status === "active" ? "active" : "stopped",
      }),
    );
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

  /**
   * A new thread is idle until its first turn starts. One that still is after
   * a full check interval has lost its turn's notifications instead.
   */
  private mayAwaitFirstTurn({ run, startedAt }: OtherThread): boolean {
    return (
      run.phase === "launched" &&
      this.now().getTime() - Date.parse(startedAt ?? "") < SUBAGENT_CHECK_MS
    );
  }

  private advance(thread: OtherThread, event: SubagentRunEvent): void {
    const { run } = thread.run;
    thread.run = advanceRun(thread.run, event);
    if (thread.run.run !== run) thread.startedAt = this.now().toISOString();
    if (isRunning(thread.run)) thread.unconfirmed = false;
  }

  /** A parent started the thread, unless the thread already said more. */
  private launch(
    thread: OtherThread,
    startedAt: string,
    reporterId: string,
    sessionThreadId: string,
  ): void {
    if (reporterId !== sessionThreadId) thread.parentId = reporterId;
    const { run } = thread.run;
    this.advance(thread, { type: "launched" });
    if (thread.run.run !== run) thread.startedAt = startedAt;
  }

  private nameOf(threadId: string): string {
    return agentName(threadId, this.threads.get(threadId));
  }

  private runningThreads(): [string, OtherThread][] {
    return [...this.threads].filter(
      ([, thread]) => thread.subagent && isRunning(thread.run),
    );
  }

  /** Apply evidence about a thread and publish a change it makes. */
  private update(threadId: string, apply: (thread: OtherThread) => void): void {
    const before = this.published();
    const thread = this.threads.get(threadId) ?? this.remember(threadId);
    const wasRunning = isRunning(thread.run);
    thread.revision++;
    apply(thread);
    if (wasRunning && !isRunning(thread.run)) {
      // Keep the map ordered by how recently each thread settled.
      this.threads.delete(threadId);
      this.threads.set(threadId, thread);
    }
    if (this.published() === before) return;
    this.syncSweep();
    this.onChange();
  }

  /** All that a snapshot says about children, to notice any change to it. */
  private published(): string {
    return JSON.stringify([this.running(), this.states()]);
  }

  private remember(threadId: string): OtherThread {
    const settled = [...this.threads].filter(
      ([, thread]) => !(thread.subagent && isRunning(thread.run)),
    );
    for (const [id] of settled.slice(0, -(REMEMBERED_THREAD_LIMIT - 1)))
      this.threads.delete(id);
    const thread: OtherThread = {
      subagent: false,
      run: NO_RUN,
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

/** What a thread's or turn's own notification says about its run. */
function threadEvent(
  method: string,
  params: Record<string, unknown>,
): SubagentRunEvent | null {
  if (method === "thread/closed") return { type: "stopped" };
  if (method === "thread/status/changed") {
    const type = optionalString(record(params.status)?.type);
    if (type === "active" || type === "idle" || type === "systemError")
      return { type };
    return type === "notLoaded" ? { type: "stopped" } : null;
  }
  const turn = record(params.turn);
  const turnId = optionalString(turn?.id);
  if (!turnId) return null;
  if (method === "turn/started") return { type: "turnStarted", turnId };
  if (method !== "turn/completed") return null;
  const outcome = TURN_OUTCOMES[optionalString(turn?.status) ?? ""];
  return { type: "turnEnded", turnId, outcome: outcome ?? "settled" };
}

/** A child's published status; none before it is known to have run. */
function statusOf({
  subagent,
  run,
}: OtherThread): ProviderSubagentState["status"] | undefined {
  if (!subagent || run.phase === "none") return undefined;
  return isRunning(run) ? "running" : run.outcome;
}

/** `/root/probe_silent` is shown as the task name the model chose. */
function agentName(threadId: string, thread: OtherThread | undefined): string {
  return thread?.path?.split("/").filter(Boolean).at(-1) ?? threadId;
}
