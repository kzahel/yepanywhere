/**
 * The turn loop of one live pi RPC session: it sends each queued user message
 * as a `prompt` and streams pi's events until the turn settles. pi.ts owns
 * the process and wires this in; see topics/pi-provider.md.
 */
import type { ChildProcess } from "node:child_process";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { getLogger } from "../../logging/logger.js";
import { stopProcessTree } from "../../utils/processTree.js";
import { inputTakenNotice } from "../input-taken.js";
import type { MessageQueue } from "../messageQueue.js";
import type { SDKMessage } from "../types.js";
import {
  piContextUsageFrame,
  type PiSessionState,
  type PiThinkingState,
  readPiContextUsage,
  setPiThinkingLevel,
} from "./pi-controls.js";
import {
  createPiStreamState,
  mapPiEvent,
  piUserImageBlock,
  type PiStreamState,
  resetPiAssistantStream,
  resetPiTurnStream,
} from "./pi-event-mapping.js";
import {
  piEffortRetryNotice,
  type PiRefusedTurn,
  readPiRefusedTurn,
  setAsideRefusedPiTurn,
} from "./pi-refused-turn.js";
import type { PiAgentEvent, PiRpcClient } from "./pi-rpc-client.js";
import type { PiImageContent, PreservedPiSteer } from "./pi-steering.js";
import {
  namePiUserTurn,
  piExtensionLoaded,
  piNamesUserTurns,
  withdrawPiUserTurn,
} from "./pi-user-turns.js";
import type { StartSessionOptions } from "./types.js";

/**
 * Pi answers `prompt` once it accepts, queues, or handles it; a handled
 * extension command answers only after its handler finishes. The response is
 * advisory (see `PiPrompt`), so this bounds how long YA listens for it.
 */
const PI_PROMPT_RESPONSE_TIMEOUT_MS = 120_000;

/**
 * How many times one turn may be retried at a lower thinking level.
 *
 * A rejection normally names the whole accepted set, so the first retry lands
 * on a usable level; the cap is there for a server that refuses one level at a
 * time, and it stops well short of resending the same prompt indefinitely.
 */
const MAX_EFFORT_RETRIES_PER_TURN = 3;

export interface PiRuntimeState {
  turnActive: boolean;
  effortRetryActive: boolean;
  lastRawProviderEventAt: Date | null;
  lastRawProviderEventSource: string | null;
}

export interface PiLoopSession {
  client: PiRpcClient;
  proc: ChildProcess;
  sessionId: string;
  queue: MessageQueue;
  signal: AbortSignal;
  options: StartSessionOptions;
  runtime: PiRuntimeState;
  terminalEvent: PiStreamState["terminalEvent"];
  /**
   * What this session asks for now. A refused turn lowers it so the next turn
   * starts from the level that worked; while YA has not chosen one, pi's own
   * active level (a fresh session's `medium`) is as retryable as a picked
   * one. Live controls change it between turns.
   */
  thinking: PiThinkingState;
  detachPermissionBridge?: () => void;
  markSteersDelivered?: (
    source?: "user_message" | "turn_complete",
    messageId?: string,
  ) => void;
  takePreservedSteers?: () => PreservedPiSteer[];
}

/**
 * Shared event buffer fed by the single stdout subscription, drained both
 * during active turns and while idle (e.g. manual /compact boundaries). It
 * also reports the child's exit and the session's abort to a waiting loop.
 */
class PiEventFeed {
  readonly stream: PiStreamState;
  processExited = false;
  /** Whether a run started since the current turn's latest prompt send. */
  runStartedSinceSend = false;
  private readonly events: SDKMessage[] = [];
  private readonly input: ReturnType<MessageQueue[typeof Symbol.asyncIterator]>;
  private nextInput: Promise<IteratorResult<SDKUserMessage>> | null = null;
  private wakeWaiter: (() => void) | null = null;
  private readonly unsubscribe: () => void;

  constructor(private readonly session: PiLoopSession) {
    const { client, proc, queue, signal, terminalEvent } = session;
    this.input = queue[Symbol.asyncIterator]();
    this.stream = createPiStreamState(terminalEvent);
    this.unsubscribe = client.subscribe(this.onEvent);
    proc.once("exit", this.onExit);
    if (proc.exitCode != null || proc.signalCode != null) this.onExit();
    signal.addEventListener("abort", this.onAbort);
    if (signal.aborted) this.onAbort();
  }

  get isEmpty(): boolean {
    return this.events.length === 0;
  }

  shift(): SDKMessage | undefined {
    return this.events.shift();
  }

  wake(): void {
    this.wakeWaiter?.();
  }

  /** The next user message or the end of input; undefined on other news. */
  async waitForInput(): Promise<IteratorResult<SDKUserMessage> | undefined> {
    this.nextInput ??= this.input.next();
    const result = await Promise.race([
      this.nextInput,
      new Promise<undefined>((resolve) => {
        this.wakeWaiter = () => resolve(undefined);
      }),
    ]);
    this.wakeWaiter = null;
    if (result) this.nextInput = null;
    return result;
  }

  async waitForNews(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.wakeWaiter = resolve;
      setTimeout(resolve, 200);
    });
    this.wakeWaiter = null;
  }

  async close(): Promise<void> {
    const { proc, signal, runtime, detachPermissionBridge } = this.session;
    runtime.turnActive = false;
    runtime.effortRetryActive = false;
    detachPermissionBridge?.();
    this.unsubscribe();
    await this.input.return();
    proc.off("exit", this.onExit);
    signal.removeEventListener("abort", this.onAbort);
    stopProcessTree(proc);
  }

  private readonly onEvent = (event: PiAgentEvent): void => {
    const { runtime, sessionId, terminalEvent, thinking } = this.session;
    runtime.lastRawProviderEventAt = new Date();
    runtime.lastRawProviderEventSource = `pi:event:${event.type}`;
    if (event.type === "agent_start") {
      this.runStartedSinceSend = true;
      runtime.turnActive = true;
    } else if (event.type === terminalEvent) {
      runtime.turnActive = false;
    } else if (event.type === "message_start") {
      this.onMessageStart(event);
    }
    if (
      event.type === "thinking_level_changed" &&
      typeof event.level === "string"
    )
      thinking.level = event.level;
    for (const sdk of mapPiEvent(event, sessionId, this.stream)) {
      this.events.push(sdk);
    }
    this.wake();
  };

  private onMessageStart(event: PiAgentEvent): void {
    const started = event.message as
      | {
          role?: unknown;
          yaMessageId?: string;
          yaInputMessageIds?: string[];
        }
      | undefined;
    if (started?.role !== "user") return;
    const { yaMessageId, yaInputMessageIds } = started;
    this.session.markSteersDelivered?.("user_message", yaMessageId);
    if (yaMessageId)
      this.events.push(
        inputTakenNotice(
          this.session.sessionId,
          yaInputMessageIds ?? [yaMessageId],
        ),
      );
  }

  private readonly onExit = (): void => {
    this.processExited = true;
    this.session.runtime.turnActive = false;
    void this.input.return();
    this.wake();
  };

  private readonly onAbort = (): void => {
    const { proc, runtime, sessionId } = this.session;
    runtime.turnActive = false;
    getLogger().info({ sessionId }, "Aborting pi process");
    stopProcessTree(proc);
    void this.input.return();
    this.wake();
  };
}

/**
 * One turn's prompt, sent again after each refusal of its thinking level.
 *
 * A prompt that starts no run never reaches `agent_settled`: an extension
 * command or input handler consumed it (Pi 0.99+ reports `disposition:
 * "handled"`), or Pi rejected it before acceptance. Its response ends the turn
 * instead. A handled command may still start its own run, so the turn ends
 * only when none started and Pi reports itself idle. Older Pi omits the
 * disposition, and only the settled event ends the turn there.
 */
class PiPrompt {
  /** The turn's result, once a response ended it. */
  end: SDKMessage | null = null;
  private sends = 0;

  constructor(
    private readonly session: PiLoopSession,
    private readonly feed: PiEventFeed,
    private readonly content: {
      text: string;
      images: PiImageContent[];
      /** YA UUIDs this prompt stands for, its own message's last. */
      inputIds: string[];
      messageUuid: string | undefined;
    },
  ) {}

  send(): void {
    const { client, sessionId } = this.session;
    const { text, inputIds } = this.content;
    const send = ++this.sends;
    this.feed.runStartedSinceSend = false;
    // The prompt must follow its name without an await (see namePiUserTurn).
    void namePiUserTurn(client, inputIds, text);
    this.deliver(send).catch((error: unknown) => {
      getLogger().debug(
        { sessionId, err: error },
        "pi prompt response unavailable; waiting for agent_settled",
      );
    });
  }

  private async deliver(send: number): Promise<void> {
    const { client, options, sessionId } = this.session;
    const { text, images, messageUuid } = this.content;
    const response = await client.request(
      {
        type: "prompt",
        message: text,
        ...(images.length > 0 ? { images } : {}),
      },
      PI_PROMPT_RESPONSE_TIMEOUT_MS,
    );
    if (send !== this.sends) return;
    if (!response.success) {
      this.endTurn(send, response.error ?? "pi rejected the prompt");
      return;
    }
    if (messageUuid) options.onNativeInputConsumed?.(sessionId, messageUuid);
    const disposition = (response.data as { disposition?: unknown } | undefined)
      ?.disposition;
    if (disposition !== "handled" || this.feed.runStartedSinceSend) return;
    const state = await client.request({ type: "get_state" }, 5000);
    if (
      this.feed.runStartedSinceSend ||
      !state.success ||
      (state.data as PiSessionState).isStreaming === true
    ) {
      return;
    }
    this.endTurn(send);
  }

  private endTurn(send: number, error?: string): void {
    if (send !== this.sends) return;
    const { client, runtime, sessionId } = this.session;
    withdrawPiUserTurn(client, this.content.inputIds.at(-1));
    runtime.turnActive = false;
    this.end = {
      type: "result",
      session_id: sessionId,
      ...(error ? { error } : {}),
    } as SDKMessage;
    this.feed.wake();
  }
}

/**
 * Session loop. Process + RPC client are already up and the session id is
 * known. Yields an init message first, then per queued user turn sends a
 * `prompt` and streams agent events until `agent_settled`.
 */
export async function* runPiSession(
  session: PiLoopSession,
): AsyncGenerator<SDKMessage, void, undefined> {
  const { signal, sessionId, options } = session;
  const feed = new PiEventFeed(session);
  try {
    // Keep startup inside the cleanup boundary: consumers can stop at init.
    yield {
      type: "system",
      subtype: "init",
      session_id: sessionId,
      cwd: options.cwd,
    } as SDKMessage;

    while (!signal.aborted && !feed.processExited) {
      while (!feed.isEmpty) {
        const passive = feed.shift();
        if (passive) yield passive;
      }
      const input = await feed.waitForInput();
      if (!input) continue;
      if (input.done || signal.aborted || feed.processExited) break;
      yield* runPiTurn(session, feed, input.value);
    }
  } finally {
    await feed.close();
  }
}

async function* runPiTurn(
  session: PiLoopSession,
  feed: PiEventFeed,
  message: SDKUserMessage,
): AsyncGenerator<SDKMessage, void, undefined> {
  const { client, sessionId, signal, thinking } = session;
  // Launch instructions travel in pi's system prompt, never this text.
  const text = piMessageText(message);
  const images = piMessageImages(message);
  const extensionLoaded = await piExtensionLoaded(client);
  const steers = session.takePreservedSteers?.() ?? [];
  const inputIds = (await piNamesUserTurns(client))
    ? [...steers, message].flatMap(({ uuid }) => uuid ?? [])
    : [];

  yield piUserEcho(sessionId, message.uuid, text, images);

  resetPiTurnStream(feed.stream);
  const prompt = new PiPrompt(session, feed, {
    text:
      steers.length > 0
        ? [...steers.map((steer) => steer.text), text]
            .filter(Boolean)
            .join("\n\n")
        : text,
    images: [...steers.flatMap((steer) => steer.images), ...images],
    inputIds,
    messageUuid: message.uuid,
  });
  prompt.send();

  // `agent_settled` flips this true after retries, compaction, and queued
  // continuations finish; the drain loop stops only at that boundary.
  let turnComplete = false;
  let effortRetries = 0;
  while (!signal.aborted) {
    if (prompt.end && feed.isEmpty) {
      yield prompt.end;
      return;
    }
    while (!feed.isEmpty) {
      const sdk = feed.shift();
      if (!sdk) continue;
      if (sdk.type !== "result") {
        yield sdk;
        continue;
      }
      const refused =
        effortRetries < MAX_EFFORT_RETRIES_PER_TURN
          ? readPiRefusedTurn(sdk, thinking)
          : undefined;
      if (refused) {
        effortRetries += 1;
        if (
          yield* retryRefusedTurn(
            session,
            feed,
            prompt,
            refused,
            extensionLoaded,
          )
        )
          continue;
      }
      turnComplete = true;
      session.markSteersDelivered?.("turn_complete");
      yield* withContextUsage(client, sessionId, thinking, sdk);
    }
    if (turnComplete) return;
    if (feed.processExited) {
      yield {
        type: "result",
        session_id: sessionId,
        error: "pi process exited mid-turn",
      } as SDKMessage;
      return;
    }
    await feed.waitForNews();
  }
}

/**
 * Lower the level a refused turn asked for and, when the turn could be set
 * aside, send its prompt again. Returns whether it was sent.
 *
 * A turn the model server refused because of the thinking level is retried
 * lower rather than handed back as a failure: the level came from a picker
 * that offered it, so the user has no way to know which of the offered levels
 * this model takes.
 */
async function* retryRefusedTurn(
  { client, runtime, sessionId, thinking }: PiLoopSession,
  feed: PiEventFeed,
  prompt: PiPrompt,
  { record, lowered }: PiRefusedTurn,
  extensionLoaded: boolean,
): AsyncGenerator<SDKMessage, boolean, undefined> {
  runtime.effortRetryActive = true;
  try {
    // Set aside before changing the level: pi records the level
    // change on its active branch, which the set-aside moves.
    const setAside: { ok: boolean; entryId?: string } = extensionLoaded
      ? await setAsideRefusedPiTurn(client, record, sessionId)
      : { ok: false };
    thinking.effort = lowered;
    thinking.level = await setPiThinkingLevel(client, lowered).catch(
      () => lowered,
    );
    yield piEffortRetryNotice(sessionId, record, setAside.ok, setAside.entryId);
    if (setAside.ok) {
      resetPiAssistantStream(feed.stream);
      prompt.send();
    }
    return setAside.ok;
  } finally {
    runtime.effortRetryActive = false;
  }
}

/**
 * A settled turn's result with pi's context reading: a meter frame, and the
 * model's window on the result, where Process records observed windows.
 */
async function* withContextUsage(
  client: PiRpcClient,
  sessionId: string,
  thinking: PiThinkingState,
  result: SDKMessage,
): AsyncGenerator<SDKMessage, void, undefined> {
  const usage = await readPiContextUsage(client, 2_000).catch(() => undefined);
  if (!usage) {
    yield result;
    return;
  }
  const frame = piContextUsageFrame(sessionId, usage);
  if (frame) yield frame;
  yield thinking.model
    ? ({
        ...result,
        modelUsage: {
          [thinking.model]: { contextWindow: usage.contextWindow },
        },
      } as SDKMessage)
    : result;
}

function piUserEcho(
  sessionId: string,
  uuid: SDKUserMessage["uuid"],
  text: string,
  images: PiImageContent[],
): SDKMessage {
  return {
    type: "user",
    uuid,
    session_id: sessionId,
    message: {
      role: "user",
      content: images.length
        ? [
            ...(text ? [{ type: "text" as const, text }] : []),
            ...images.map(({ data, mimeType }) =>
              piUserImageBlock(data, mimeType),
            ),
          ]
        : text,
    },
  } as SDKMessage;
}

function piMessageText(message: SDKUserMessage): string {
  const content = message.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .flatMap((block) =>
        typeof block === "object" && block !== null && block.type === "text"
          ? [block.text]
          : [],
      )
      .join("\n");
  }
  return "";
}

function piMessageImages(message: SDKUserMessage): PiImageContent[] {
  const content = message.message?.content;
  if (!Array.isArray(content)) return [];
  const images: PiImageContent[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as {
      type?: string;
      source?: { type?: string; media_type?: string; data?: string };
    };
    if (b.type === "image" && b.source?.type === "base64" && b.source.data) {
      images.push({
        type: "image",
        data: b.source.data,
        mimeType: b.source.media_type || "image/png",
      });
    }
  }
  return images;
}
