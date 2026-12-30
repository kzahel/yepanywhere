import {
  createClaudeSteerBackgroundBashMatcher,
  type ClaudeSteerBackgroundBashSettings,
} from "@yep-anywhere/shared";
import type { MessageQueue } from "../messageQueue.js";
import type { SDKMessage, UserMessage } from "../types.js";

const DEFAULT_RETRY_DELAY_MS = 1_000;
const DEFAULT_MAX_ATTEMPTS = 13;

interface ForegroundBash {
  command: string;
}

interface ClaudeSteerBackgroundControllerOptions {
  settings: ClaudeSteerBackgroundBashSettings;
  backgroundTask: (toolUseId: string) => Promise<boolean>;
  signal?: AbortSignal;
  retryDelay?: () => Promise<void>;
  maxAttempts?: number;
}

function waitForRetry(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(finish, DEFAULT_RETRY_DELAY_MS);
    timeout.unref?.();

    function finish(): void {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", finish);
      resolve();
    }

    signal?.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Resolves true once the queue hands `message` to the SDK, false if it is
 * removed first. Matches by uuid: the queue may hold a prepared copy, so the
 * pushed object itself need never appear. A replacement is awaited instead.
 */
export function waitForMessageYield(
  queue: MessageQueue,
  message: UserMessage,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  let awaited = message;
  const isMessage = (other: UserMessage) =>
    other === awaited || (!!awaited.uuid && other.uuid === awaited.uuid);
  return new Promise((resolve) => {
    const finish = (yielded: boolean) => {
      unsubscribeYielded();
      unsubscribeRemoved();
      signal.removeEventListener("abort", onAbort);
      resolve(yielded);
    };
    const onAbort = () => finish(false);
    const unsubscribeYielded = queue.subscribeYielded((messages) => {
      if (messages.some(isMessage)) finish(true);
    });
    const unsubscribeRemoved = queue.subscribeRemoved(
      (messages, replacement) => {
        if (!messages.some(isMessage)) return;
        if (replacement) awaited = replacement;
        else finish(false);
      },
    );
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function messageContent(message: SDKMessage) {
  return Array.isArray(message.message?.content) ? message.message.content : [];
}

/**
 * Tracks only blocking Bash tool calls visible in the main Claude stream.
 * A successful targeted background request removes the call immediately;
 * its synthetic tool_result will later confirm the same transition.
 */
export class ClaudeSteerBackgroundController {
  /** Main-turn tool calls of any kind that have no result yet. */
  private readonly unsettledTools = new Set<string>();
  private compacting = false;
  private readonly foregroundBash = new Map<string, ForegroundBash>();
  private readonly backgroundInFlight = new Map<string, Promise<void>>();
  private readonly matchesCommand: (command: string) => boolean;
  private readonly backgroundTask: (toolUseId: string) => Promise<boolean>;
  private readonly signal?: AbortSignal;
  private readonly retryDelay: () => Promise<void>;
  private readonly maxAttempts: number;

  constructor(options: ClaudeSteerBackgroundControllerOptions) {
    this.matchesCommand = createClaudeSteerBackgroundBashMatcher(
      options.settings,
    );
    this.backgroundTask = options.backgroundTask;
    this.signal = options.signal;
    this.retryDelay = options.retryDelay ?? (() => waitForRetry(this.signal));
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  observe(message: SDKMessage): void {
    if (message.parent_tool_use_id) return;
    if (message.type === "result") {
      this.unsettledTools.clear();
      this.compacting = false;
      return;
    }
    if (message.type === "system") {
      if (message.subtype === "status")
        this.compacting = message.status === "compacting";
      else if (message.subtype === "compact_boundary") this.compacting = false;
      return;
    }

    // A call counts from its first streamed byte: `now` would discard a command
    // Claude is still writing, or cancel it in the gap before it starts.
    if (message.type === "stream_event") {
      const event = message.event as
        | { type?: string; content_block?: { type?: string; id?: unknown } }
        | undefined;
      if (
        event?.type === "content_block_start" &&
        event.content_block?.type === "tool_use" &&
        typeof event.content_block.id === "string"
      )
        this.unsettledTools.add(event.content_block.id);
      return;
    }

    if (message.type === "assistant") {
      for (const block of messageContent(message)) {
        const input =
          block.input !== null && typeof block.input === "object"
            ? (block.input as Record<string, unknown>)
            : null;
        const command = input?.command;
        if (block.type === "tool_use" && typeof block.id === "string")
          this.unsettledTools.add(block.id);
        if (
          block.type === "tool_use" &&
          block.name === "Bash" &&
          typeof block.id === "string" &&
          typeof command === "string" &&
          input?.run_in_background !== true
        ) {
          this.foregroundBash.set(block.id, {
            command,
          });
        }
      }
      return;
    }

    if (message.type === "user") {
      for (const block of messageContent(message)) {
        if (
          block.type === "tool_result" &&
          typeof block.tool_use_id === "string"
        ) {
          this.unsettledTools.delete(block.tool_use_id);
          this.foregroundBash.delete(block.tool_use_id);
        }
      }
    }
  }

  /**
   * Claude's `now` lane rejects every tool call that has not started, telling
   * Claude the user declined it. Keep `now` for cutting a reply short; while
   * tool calls are outstanding, `next` plus backgrounding is as prompt and
   * cancels nothing. During a compaction `now` would discard the summary.
   */
  withoutToolCancellation(steer: UserMessage): UserMessage {
    if (
      !steer.metadata?.steerNow ||
      (this.unsettledTools.size === 0 && !this.compacting)
    )
      return steer;
    return { ...steer, metadata: { ...steer.metadata, steerNow: undefined } };
  }

  /** Backgrounds eligible calls once a steer has reached the SDK. */
  async backgroundAfter(yielded: Promise<boolean>): Promise<void> {
    if (!(await yielded)) return;
    // MessageQueue resolves the SDK's pending next() first. One event loop
    // turn lets the SDK write that steer before the control call.
    await new Promise((resolve) => setImmediate(resolve));
    await this.backgroundEligible();
  }

  async backgroundEligible(): Promise<void> {
    const eligibleIds = [...this.foregroundBash.entries()]
      .filter(([, bash]) => this.matchesCommand(bash.command))
      .map(([toolUseId]) => toolUseId);
    await Promise.all(
      eligibleIds.map((toolUseId) => this.background(toolUseId)),
    );
  }

  private background(toolUseId: string): Promise<void> {
    const current = this.backgroundInFlight.get(toolUseId);
    if (current !== undefined) return current;

    const attempt = this.attemptBackground(toolUseId).finally(() => {
      this.backgroundInFlight.delete(toolUseId);
    });
    this.backgroundInFlight.set(toolUseId, attempt);
    return attempt;
  }

  private async attemptBackground(toolUseId: string): Promise<void> {
    for (let attempt = 0; attempt < this.maxAttempts; attempt += 1) {
      if (this.signal?.aborted || !this.foregroundBash.has(toolUseId)) {
        return;
      }
      if (await this.backgroundTask(toolUseId)) {
        this.foregroundBash.delete(toolUseId);
        return;
      }
      if (attempt + 1 < this.maxAttempts) {
        await this.retryDelay();
      }
    }
  }
}
