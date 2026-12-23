import {
  PROVIDER_WORK_ITEM_LIMIT,
  type ProviderWorkItem,
} from "@yep-anywhere/shared";
import type { ProviderRetentionSnapshot } from "../types.js";
import { withCodexTimeout } from "./codex-session-state.js";
import {
  CodexSubagentWork,
  optionalString,
  record,
} from "./codex-subagent-work.js";

interface NotificationLike {
  method: string;
  params?: unknown;
}

function isoFromMs(value: unknown): string | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? new Date(value).toISOString()
    : undefined;
}

/** The model-facing command, e.g. `sleep 300` rather than `zsh -lc '…'`. */
function commandLabel(item: Record<string, unknown>): string | undefined {
  const actions = item.commandActions;
  if (Array.isArray(actions) && actions.length === 1) {
    const command = optionalString(record(actions[0])?.command);
    if (command) return command;
  }
  return optionalString(item.command);
}

/**
 * Records Codex work its thread status does not show: unified-exec
 * processes and subagent threads that are still running, during or after
 * their turn, and what the active turn waits on (`clock.sleep`,
 * `wait_agent`). It sees every notification as it arrives, so work that ends
 * between turns clears at once. A running subagent retains the session; a
 * background terminal is recorded without retaining it
 * (topics/provider-wait-and-background-work.md).
 */
export class CodexProviderWorkTracker {
  private readonly terminals = new Map<string, ProviderWorkItem>();
  private readonly subagents: CodexSubagentWork;
  private readonly waits = new Map<string, ProviderWorkItem>();
  private lastUpdatedAt: Date | null = null;
  private reconcileGeneration = 0;
  /** Items that ended while a list request was in flight, if one is. */
  private endedDuringReconcile: Set<string> | null = null;

  constructor(
    private readonly onChange: () => void,
    /** Sends an app-server request; no answer while the thread is not ready. */
    private readonly request: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<unknown>,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.subagents = new CodexSubagentWork(
      () => this.changed(),
      (threadId) =>
        this.request("thread/read", { threadId, includeTurns: false }),
      now,
    );
  }

  getSnapshot(): ProviderRetentionSnapshot {
    const subagents = this.subagents.running();
    return {
      retained: subagents.length > 0,
      reasons:
        subagents.length > 0
          ? [`codex-running-subagents:${subagents.length}`]
          : [],
      liveTaskCount: subagents.length,
      lastUpdatedAt: this.lastUpdatedAt,
      // Subagents first: a list cut at the limit must show what retains.
      backgroundWork: [...subagents, ...this.terminals.values()].slice(
        0,
        PROVIDER_WORK_ITEM_LIMIT,
      ),
      foregroundWaits: [...this.waits.values()],
    };
  }

  /** A new app-server process: the previous one's work died with it. */
  reset(): void {
    this.reconcileGeneration++;
    this.endedDuringReconcile = null;
    if (
      this.terminals.size === 0 &&
      this.subagents.running().length === 0 &&
      this.waits.size === 0
    ) {
      this.subagents.clear();
      return;
    }
    this.terminals.clear();
    this.subagents.clear();
    this.waits.clear();
    this.changed();
  }

  /**
   * The session ended. Its last snapshot stands: a release here would hand
   * held input to a process that is going away.
   */
  close(): void {
    this.subagents.close();
  }

  observe(notification: NotificationLike, threadId: string): void {
    const params = record(notification.params);
    if (!params) return;
    if (threadId && params.threadId !== threadId) {
      this.observeOtherThread(notification.method, params, threadId);
      return;
    }

    switch (notification.method) {
      case "item/started":
        this.itemStarted(record(params.item), params.startedAtMs, threadId);
        return;
      case "item/completed":
        this.itemCompleted(record(params.item), threadId);
        return;
      case "turn/completed":
        // Nothing waits once the turn has ended.
        if (this.waits.size > 0) {
          this.waits.clear();
          this.changed();
        }
        void this.reconcile(threadId);
        void this.subagents.reconcile();
        return;
      case "thread/closed":
        this.reset();
        return;
    }
  }

  /**
   * Another thread on the session's connection. Its commands and waits are
   * its own, not this session's; only whether a subagent runs matters here.
   */
  private observeOtherThread(
    method: string,
    params: Record<string, unknown>,
    sessionThreadId: string,
  ): void {
    const threadId = optionalString(params.threadId);
    if (!threadId) return;
    const item = record(params.item);
    if (!item) {
      this.subagents.observeThread(method, threadId, params);
      return;
    }
    // A subagent can start subagents of its own.
    if (!this.subagents.isSubagent(threadId)) return;
    if (method === "item/started" && item.type === "subAgentActivity") {
      this.subagents.observeActivity(
        item,
        isoFromMs(params.startedAtMs) ?? this.now().toISOString(),
        sessionThreadId,
        threadId,
      );
    } else if (
      method === "item/completed" &&
      item.type === "collabAgentToolCall"
    ) {
      this.subagents.observeAgentToolCall(
        item,
        this.now().toISOString(),
        sessionThreadId,
        threadId,
      );
    }
  }

  private itemStarted(
    item: Record<string, unknown> | null,
    startedAtMs: unknown,
    threadId: string,
  ): void {
    const id = optionalString(item?.id);
    if (!item || !id) return;
    const startedAt = isoFromMs(startedAtMs) ?? this.now().toISOString();

    if (item.type === "sleep") {
      const durationMs = item.durationMs;
      this.waits.set(id, {
        id,
        kind: "sleep",
        label: "clock.sleep",
        providerType: "clock.sleep",
        startedAt,
        ...(typeof durationMs === "number" && Number.isFinite(durationMs)
          ? {
              until: new Date(Date.parse(startedAt) + durationMs).toISOString(),
            }
          : {}),
        source: "codex:item/started",
      });
      this.changed();
      return;
    }

    if (
      item.type === "collabAgentToolCall" &&
      item.tool === "wait" &&
      item.status === "inProgress"
    ) {
      this.waits.set(id, {
        id,
        kind: "subagent",
        label: this.subagents.waitLabel(item.receiverThreadIds) ?? "wait_agent",
        providerType: "collaboration.wait_agent",
        startedAt,
        source: "codex:item/started",
      });
      this.changed();
      return;
    }

    if (item.type === "subAgentActivity") {
      this.subagents.observeActivity(item, startedAt, threadId, threadId);
      return;
    }

    // Only unified-exec processes can outlive their tool call.
    if (
      item.type !== "commandExecution" ||
      item.source !== "unifiedExecStartup" ||
      item.status !== "inProgress"
    ) {
      return;
    }
    const command = optionalString(item.command);
    this.terminals.set(id, {
      id,
      kind: "shell",
      label: commandLabel(item) ?? id,
      providerType: "unifiedExecStartup",
      ...(command ? { command } : {}),
      startedAt,
      source: "codex:item/started",
    });
    this.changed();
  }

  private itemCompleted(
    item: Record<string, unknown> | null,
    threadId: string,
  ): void {
    const id = optionalString(item?.id);
    if (!item || !id) return;
    this.endedDuringReconcile?.add(id);
    if (item.type === "collabAgentToolCall") {
      this.subagents.observeAgentToolCall(
        item,
        this.now().toISOString(),
        threadId,
        threadId,
      );
    }
    if (this.waits.delete(id) || this.terminals.delete(id)) this.changed();
  }

  /**
   * Align with `thread/backgroundTerminals/list` once per turn boundary
   * (no polling). It catches exits Codex never reported and processes YA
   * missed. Older or non-experimental servers simply fail the request.
   */
  private async reconcile(threadId: string): Promise<void> {
    if (!threadId) return;
    const generation = ++this.reconcileGeneration;
    const ended = new Set<string>();
    this.endedDuringReconcile = ended;
    const knownAtRequest = new Set(this.terminals.keys());
    let response: unknown;
    try {
      response = await withCodexTimeout(
        this.request("thread/backgroundTerminals/list", {
          threadId,
          limit: PROVIDER_WORK_ITEM_LIMIT,
        }),
        5_000,
        "Codex background terminal list",
      );
    } catch {
      response = null;
    }
    if (generation !== this.reconcileGeneration) return;
    this.endedDuringReconcile = null;
    const data = record(response)?.data;
    if (!Array.isArray(data)) return;

    const listed = new Map<string, Record<string, unknown>>();
    for (const entry of data) {
      const terminal = record(entry);
      const id = optionalString(terminal?.itemId);
      if (terminal && id) listed.set(id, terminal);
    }
    let changed = false;
    for (const id of knownAtRequest) {
      if (!listed.has(id) && this.terminals.delete(id)) changed = true;
    }
    for (const [id, terminal] of listed) {
      if (this.terminals.has(id) || ended.has(id)) {
        continue;
      }
      const command = optionalString(terminal.command);
      this.terminals.set(id, {
        id,
        kind: "shell",
        label: command ?? id,
        providerType: "unifiedExecStartup",
        ...(command ? { command } : {}),
        source: "codex:thread/backgroundTerminals/list",
      });
      changed = true;
    }
    if (changed) this.changed();
  }

  private changed(): void {
    this.lastUpdatedAt = this.now();
    this.onChange();
  }
}
