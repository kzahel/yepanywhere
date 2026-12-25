import { randomUUID } from "node:crypto";
import type {
  SessionQueuedMessageSummary,
  SessionQueuedYaCommand,
  SyntheticSessionBoundaryCommand,
} from "@yep-anywhere/shared";

export type PendingYaCommand = {
  command: SessionQueuedYaCommand;
  content: SyntheticSessionBoundaryCommand;
  tempId: string;
  timestamp: string;
  userTurnVersion: number;
  completionStarted: boolean;
};

/** The queue a pending command shows up in, and what runs once none is left. */
export interface PendingYaCommandHost {
  readonly userTurnVersion: number;
  emitDeferredQueueChange(
    reason: "queued" | "promoted",
    tempId: string,
    yaCommand: SessionQueuedYaCommand,
  ): void;
  onLastCommandCompleted(): void;
}

/** YA-local commands awaiting a provider turn boundary, never provider input. */
export class PendingYaCommands {
  private entries: PendingYaCommand[] = [];

  constructor(private readonly host: PendingYaCommandHost) {}

  get size(): number {
    return this.entries.length;
  }

  summaries(): SessionQueuedMessageSummary[] {
    return this.entries.map((entry) => ({
      tempId: entry.tempId,
      content: entry.content,
      timestamp: entry.timestamp,
      kind: "ya-command" as const,
      yaCommand: entry.command,
      status: "queued" as const,
    }));
  }

  /**
   * Project a YA-local command through the queued-message UI. The command is
   * deliberately separate from both deferred and patient provider input.
   */
  queue(
    command: Extract<SessionQueuedYaCommand, "done">,
    options?: {
      content?: SyntheticSessionBoundaryCommand;
      tempId?: string;
      timestamp?: string;
      userTurnVersion?: number;
    },
  ): PendingYaCommand {
    const content: SyntheticSessionBoundaryCommand =
      options?.content ?? `/${command}`;
    const existing = this.entries.find((entry) => entry.command === command);
    if (existing) {
      if (existing.content !== content) {
        existing.content = content;
        this.host.emitDeferredQueueChange(
          "queued",
          existing.tempId,
          existing.command,
        );
      }
      return existing;
    }

    const entry: PendingYaCommand = {
      command,
      content,
      tempId: options?.tempId ?? `ya-${command}-${randomUUID()}`,
      timestamp: options?.timestamp ?? new Date().toISOString(),
      userTurnVersion: options?.userTurnVersion ?? this.host.userTurnVersion,
      completionStarted: false,
    };
    this.entries.push(entry);
    this.host.emitDeferredQueueChange("queued", entry.tempId, entry.command);
    return entry;
  }

  has(command?: SessionQueuedYaCommand): boolean {
    return command
      ? this.entries.some((entry) => entry.command === command)
      : this.entries.length > 0;
  }

  get(command: SessionQueuedYaCommand): PendingYaCommand | undefined {
    return this.entries.find((entry) => entry.command === command);
  }

  beginCompletion(
    command: SessionQueuedYaCommand,
  ): PendingYaCommand | undefined {
    const entry = this.get(command);
    if (!entry || entry.completionStarted) {
      return undefined;
    }
    entry.completionStarted = true;
    return entry;
  }

  releaseCompletion(tempId: string): void {
    const entry = this.entries.find((candidate) => candidate.tempId === tempId);
    if (entry) {
      entry.completionStarted = false;
    }
  }

  complete(tempId: string): boolean {
    const index = this.entries.findIndex(
      (entry) => entry.tempId === tempId && entry.completionStarted,
    );
    if (index === -1) {
      return false;
    }
    const [entry] = this.entries.splice(index, 1);
    if (!entry) {
      return false;
    }
    this.host.emitDeferredQueueChange("promoted", tempId, entry.command);
    if (this.entries.length === 0) this.host.onLastCommandCompleted();
    return true;
  }
}
