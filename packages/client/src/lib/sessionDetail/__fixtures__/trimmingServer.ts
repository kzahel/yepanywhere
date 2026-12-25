import { type ProviderName, toUrlProjectId } from "@yep-anywhere/shared";
import { trimConversationBodies } from "@yep-anywhere/shared/transcript/conversationBodyTrim";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import type { Message } from "../../../types";
import { asClientSummarySourceKey } from "../../clientSummaryStore";
import type {
  GetSessionInput,
  GetSessionResult,
  HydrateSessionMessagesInput,
  HydrateSessionMessagesResult,
  SourceApiClient,
  YaSourceRuntime,
} from "../../sourceRuntimeTypes";
import { createSourceRuntimeRegistry } from "../../sourceRuntime";
import { FakeSourceTransport } from "../../transport";
import { createSessionDetailMemoryCache } from "../sessionDetailStore";

export const TRIMMED_SOURCE_KEY = asClientSummarySourceKey("host:trimmed");

function at(second: number): string {
  return new Date(
    Date.parse("2026-12-23T10:00:00.000Z") + second * 1000,
  ).toISOString();
}

/** Text long enough to trim, whose end is not implied by its beginning. */
export function longText(label: string): string {
  return Array.from({ length: 400 }, (_, index) => `${label}-${index}`).join(
    " ",
  );
}

export function prompt(id: string, second = 0): Message {
  return {
    uuid: id,
    type: "user",
    timestamp: at(second),
    message: { role: "user", content: id },
  };
}

export function toolCall(callId: string, second = 0): Message {
  return {
    uuid: `${callId}-use`,
    type: "assistant",
    timestamp: at(second),
    message: {
      role: "assistant",
      model: "test-model",
      content: [
        {
          type: "tool_use",
          id: callId,
          name: "Bash",
          input: { command: `make && run ${longText(callId)}` },
        },
      ],
    },
  };
}

export function toolResult(callId: string, second = 0): Message {
  return {
    uuid: `${callId}-result`,
    type: "user",
    timestamp: at(second),
    toolUseResult: { stdout: longText(`${callId}-out`) },
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: callId,
          content: longText(`${callId}-out`),
        },
      ],
    },
  };
}

export function thinking(id: string, second = 0): Message {
  return {
    uuid: id,
    type: "assistant",
    timestamp: at(second),
    message: {
      role: "assistant",
      content: [{ type: "thinking", thinking: longText(`${id}-thought`) }],
    },
  };
}

/** What a trimmed response holds in place of these rows, as one window. */
export function trimWindow(
  rows: readonly Message[],
  keepNewestMs?: number,
): Message[] {
  return [...trimConversationBodies(rows, { keepNewestMs }).messages];
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

interface HydrationCall {
  ids: readonly string[];
  signal: AbortSignal | undefined;
  answer(result?: HydrateSessionMessagesResult): void;
  fail(error: unknown): void;
}

/**
 * A server holding one complete transcript. Windows honor `view`, and each
 * hydration waits for the test to answer it, so tests choose the interleaving.
 */
export class TrimmingServer implements SourceApiClient {
  readonly windowRequests: GetSessionInput[] = [];
  readonly hydrations: HydrationCall[] = [];
  /** When set, a window waits for the test instead of answering at once. */
  holdWindows = false;
  readonly heldWindows: ((reply?: GetSessionResult) => void)[] = [];
  /** When set, a catch-up fails as if its anchor broke the server's read. */
  failCatchUps = false;
  /** Number of oldest rows left out of a window as an older page. */
  olderCount = 0;

  /** The live edge servers keep whole; unset, so short transcripts trim. */
  keepNewestMs: number | undefined;

  constructor(
    public transcript: Message[],
    readonly provider: ProviderName = "claude",
  ) {}

  getSession(input: GetSessionInput): Promise<GetSessionResult> {
    this.windowRequests.push(input);
    if (this.failCatchUps && input.afterMessageId)
      return Promise.reject(new Error("catch-up failed"));
    const result = this.window(input);
    if (!this.holdWindows) return Promise.resolve(result);
    const held = deferred<GetSessionResult>();
    this.heldWindows.push((reply = result) => held.resolve(reply));
    return held.promise;
  }

  getSessionMetadata(): Promise<never> {
    return Promise.reject(new Error("not used"));
  }

  hydrateSessionMessages(
    input: HydrateSessionMessagesInput,
  ): Promise<HydrateSessionMessagesResult> {
    const reply = deferred<HydrateSessionMessagesResult>();
    this.hydrations.push({
      ids: input.messageIds,
      signal: input.signal,
      answer: (result = this.complete(input.messageIds)) =>
        reply.resolve(result),
      fail: reply.reject,
    });
    return reply.promise;
  }

  complete(ids: readonly string[]): HydrateSessionMessagesResult {
    const wanted = new Set(ids);
    const messages = this.transcript.filter((row) =>
      wanted.has(getMessageId(row)),
    );
    const found = new Set(messages.map(getMessageId));
    return { messages, missingIds: ids.filter((id) => !found.has(id)) };
  }

  window(input: GetSessionInput): GetSessionResult {
    let rows = this.transcript;
    const anchor = rows.findIndex(
      (row) => getMessageId(row) === input.afterMessageId,
    );
    const catchUp = Boolean(input.afterMessageId) && anchor >= 0;
    if (catchUp) rows = rows.slice(anchor + 1);
    else if (input.beforeMessageId)
      rows = rows.slice(
        0,
        rows.findIndex((row) => getMessageId(row) === input.beforeMessageId),
      );
    else rows = rows.slice(this.olderCount);
    const trimmed = input.view === "conversation" && !input.afterMessageId;
    const older = !input.beforeMessageId && this.olderCount > 0;
    return {
      session: {
        id: "sess-1",
        projectId: toUrlProjectId("proj-1"),
        title: null,
        fullTitle: null,
        createdAt: at(0),
        updatedAt: at(0),
        provider: this.provider,
        messageCount: this.transcript.length,
        ownership: { owner: "none" },
      },
      messages: trimmed ? trimWindow(rows, this.keepNewestMs) : rows,
      ownership: { owner: "none" },
      ...(trimmed ? { view: "conversation" as const } : {}),
      ...(catchUp
        ? {}
        : {
            pagination: {
              hasOlderMessages: older,
              totalMessageCount: this.transcript.length,
              returnedMessageCount: rows.length,
              totalCompactions: 0,
              ...(older && rows[0]
                ? { truncatedBeforeMessageId: getMessageId(rows[0]) }
                : {}),
            },
          }),
    };
  }
}

export function trimmingRuntime(server: TrimmingServer): YaSourceRuntime {
  return createSourceRuntimeRegistry({
    apiClient: server,
    sessionDetails: { cache: createSessionDetailMemoryCache() },
    defaultTransportRegistration: {
      kind: "custom",
      createTransport: () => new FakeSourceTransport(),
    },
  }).getOrCreateSourceRuntime(TRIMMED_SOURCE_KEY);
}
