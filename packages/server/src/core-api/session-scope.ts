import {
  PROJECT_BOSS_START_TEXT,
  stripIdeMetadata,
} from "@yep-anywhere/shared";
import { stripAgentApiBootstrapPrefix } from "@yep-anywhere/shared/agent-api-bootstrap";
import { stripMachineControlPrompt } from "@yep-anywhere/shared/machine-control-instructions";
import {
  formatCommandTurn,
  parseCommandTurn,
  parseLocalCommandStdout,
} from "@yep-anywhere/shared/transcript/commandTurn";
import {
  isCompactSummaryMessage,
  isRealUserTurn,
} from "@yep-anywhere/shared/transcript/messageProjection";
import { isTaskNotificationMessage } from "@yep-anywhere/shared/transcript/parseTaskNotification";
import { z } from "zod";
import { BoundedAdmission } from "../lib/boundedAdmission.js";
import { getLogger } from "../logging/logger.js";
import type {
  IssueReadOptions,
  IssueTextBatch,
} from "../sessions/issue-text-reader.js";
import type { VisibleMessageText } from "../sessions/message-text.js";
import { backingStoreSchema } from "./backing-store.js";
import type { ApiConversation, ConversationReadQuery } from "./conversation.js";
import { CoreApiError } from "./errors.js";

/**
 * What a session was asked to do, in one small answer: the user's side of the
 * whole conversation, where /conversation is both sides of its end.
 * Contract: topics/http-api-v0.md#session-scope.
 */

const DEFAULT_CHARS = 20_000;
const MIN_CHARS = 2_000;
const MAX_CHARS = 100_000;

export const scopeQuery = z
  .object({
    maxChars: z
      .string()
      .regex(/^[1-9][0-9]{0,8}$/)
      .optional()
      .describe(
        `Approximate total message text, default ${DEFAULT_CHARS}; applied within ${MIN_CHARS}–${MAX_CHARS}. A smaller total shortens each message before it leaves any out.`,
      ),
  })
  .strict();
export type SessionScopeQuery = z.infer<typeof scopeQuery>;

const excerptSchema = z.object({
  id: z
    .string()
    .describe(
      "Message id. Usually also /conversation's anchorMessageId while the message is inside its window.",
    ),
  createdAt: z.string().nullable(),
  text: z.string(),
  truncated: z
    .boolean()
    .describe("The middle of the text was cut, marked in place by […]."),
});
const scopeMessageSchema = excerptSchema.extend({
  sentBySessionId: z
    .string()
    .optional()
    .describe("The session that sent this message instead of the user."),
});

export const sessionScopeSchema = z.object({
  sessionId: z.string(),
  title: z.string().nullable(),
  provider: z.string(),
  state: z.string(),
  userMessages: z
    .array(scopeMessageSchema)
    .describe(
      "Oldest first, starting with the first prompt. Text the harness or Yep Anywhere added is left out. Messages the user later rewound can appear, and one with only an image does not.",
    ),
  omittedUserMessages: z
    .number()
    .int()
    .min(0)
    .describe("Left out between the earliest and the latest ones shown."),
  compactionSummary: excerptSchema
    .nullable()
    .describe(
      "The harness's own summary at its latest compaction, where it saves a readable one.",
    ),
  latestAgentMessage: excerptSchema
    .nullable()
    .describe(
      "The last saved agent prose; null until the whole transcript has been read. It can predate the last user message, or answer one the user rewound. Not proof of completion.",
    ),
  transcript: backingStoreSchema
    .optional()
    .describe(
      "Where the harness saves the whole session. A path is on the owning server.",
    ),
  complete: z
    .boolean()
    .describe(
      "False when later history was not read before the deadline or is being written, or earlier history was unavailable. Ask again: reading continues where it stopped.",
    ),
  skippedRecords: z
    .boolean()
    .describe(
      "A damaged or very large record was skipped, usually tool output. Asking again does not help; search the transcript if something seems missing.",
    ),
});
type ApiSessionScope = z.infer<typeof sessionScopeSchema>;
/** What the transcript answers; the session read supplies the rest. */
export type SessionScopeText = Pick<
  ApiSessionScope,
  | "userMessages"
  | "omittedUserMessages"
  | "compactionSummary"
  | "latestAgentMessage"
  | "complete"
  | "skippedRecords"
>;

const GAP = " […] ";
/** The end of a long message often holds the actual request. */
function excerpt(text: string, max: number) {
  if (text.length <= max) return { text, truncated: false };
  const tail = Math.floor((max - GAP.length) / 4);
  const head = max - GAP.length - tail;
  return {
    text: `${text.slice(0, head).trimEnd()}${GAP}${text.slice(-tail).trimStart()}`,
    truncated: true,
  };
}

/** What YA puts before a queued message: its age, or when it was sent. */
const SENT_STAMP =
  /(^|\n-{8}\n\n)(?:\((?:\d+s (?:ago|later)|had seen: ")[^\n]*\)\n\n|\[sent [^\]\n]+\]\n\n)+/g;

/** The user's own words, or undefined for a row the harness wrote. */
function authoredText(text: string): string | undefined {
  const message = { type: "user", content: text };
  const command = parseCommandTurn(text);
  if (command) return formatCommandTurn(command);
  if (
    !isRealUserTurn(message) ||
    isTaskNotificationMessage(message) ||
    parseLocalCommandStdout(text) !== null ||
    /^\[Request interrupted by user[^\]]*\]$/.test(text.trim())
  )
    return undefined;
  const typed = stripIdeMetadata(
    stripMachineControlPrompt(stripAgentApiBootstrapPrefix(text)),
  )
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(SENT_STAMP, "$1")
    .trim();
  return typed && typed !== PROJECT_BOSS_START_TEXT ? typed : undefined;
}

type StoredExcerpt = z.infer<typeof excerptSchema>;
const STORED_CHARS = 4_000;
const STORED_MESSAGES = 1_000;
/** Kept from the start of a longer session; the rest of the room is recent. */
const KEPT_FIRST = 50;

interface ScopeProgress {
  /** Every finished record has been read. */
  atEnd: boolean;
  /** And none is still being written. */
  complete: boolean;
}

/** One session's reading so far, continued from appended bytes. */
export class ScopeReading {
  cursor: string | undefined;
  private skipped = false;
  private user: StoredExcerpt[] = [];
  private dropped = 0;
  private summary: StoredExcerpt | null = null;
  private agent: StoredExcerpt | null = null;

  add(
    batch: Pick<
      IssueTextBatch,
      "messages" | "cursor" | "restarted" | "recordErrors" | "compaction"
    >,
  ) {
    if (batch.restarted) {
      this.user = [];
      this.dropped = 0;
      this.summary = this.agent = null;
    }
    this.cursor = batch.cursor;
    this.skipped = batch.recordErrors === true;
    for (const message of batch.messages) this.addMessage(message);
    const { compaction } = batch;
    // A newer compaction with no readable summary leaves an older one stale.
    if (compaction)
      this.summary = compaction.summary
        ? {
            id: compaction.id,
            createdAt: compaction.timestamp ?? null,
            ...excerpt(compaction.summary, MAX_CHARS / 4),
          }
        : null;
  }

  private addMessage({ id, role, text, timestamp }: VisibleMessageText) {
    const store = (value: string, max = STORED_CHARS): StoredExcerpt => ({
      id,
      createdAt: timestamp ?? null,
      ...excerpt(value, max),
    });
    if (role === "assistant") {
      if (text.trim()) this.agent = store(text.trim());
      return;
    }
    if (isCompactSummaryMessage({ type: "user", content: text })) {
      this.summary = store(text.trim(), MAX_CHARS / 4);
      return;
    }
    const authored = authoredText(text);
    if (!authored) return;
    const entry = store(authored);
    // A resent copy of a turn stands for the first one.
    const last = this.user.at(-1);
    if (last?.id === id) this.user[this.user.length - 1] = entry;
    else this.user.push(entry);
    if (this.user.length > STORED_MESSAGES) {
      this.user.splice(KEPT_FIRST, 1);
      this.dropped++;
    }
  }

  view(maxChars: number, { atEnd, complete }: ScopeProgress): SessionScopeText {
    return {
      ...composeScope(
        {
          user: this.user,
          dropped: this.dropped,
          summary: this.summary,
          agent: atEnd ? this.agent : null,
        },
        maxChars,
      ),
      complete,
      skippedRecords: this.skipped,
    };
  }
}

/** Shorten every message before leaving any out, then leave out the middle. */
function composeScope(
  source: {
    user: readonly StoredExcerpt[];
    dropped: number;
    summary: StoredExcerpt | null;
    agent: StoredExcerpt | null;
  },
  maxChars: number,
): Omit<SessionScopeText, "complete" | "skippedRecords"> {
  const cut = (entry: StoredExcerpt, max: number): StoredExcerpt => {
    const shown = excerpt(entry.text, max);
    return {
      ...entry,
      text: shown.text,
      truncated: entry.truncated || shown.truncated,
    };
  };
  const summary = source.summary && cut(source.summary, maxChars / 4);
  const agent = source.agent && cut(source.agent, maxChars / 8);
  const first = source.user[0] && cut(source.user[0], maxChars / 5);
  const rest = source.user.slice(1);
  let room =
    maxChars -
    (summary?.text.length ?? 0) -
    (agent?.text.length ?? 0) -
    (first?.text.length ?? 0);
  const caps = [STORED_CHARS, 2_000, 1_000, 500, 250, 120];
  const smallest = caps.at(-1)!;
  const cap =
    caps.find(
      (max) =>
        rest.reduce((sum, { text }) => sum + Math.min(text.length, max), 0) <=
        room,
    ) ?? smallest;
  const shown = rest.map((entry) => cut(entry, cap));
  // The earliest messages set the scope and the latest ones changed it.
  const early: StoredExcerpt[] = [];
  const late: StoredExcerpt[] = [];
  while (shown.length) {
    const next =
      early.length < 5 && early.length <= late.length
        ? shown[0]!
        : shown.at(-1)!;
    if (next.text.length > room) break;
    room -= next.text.length;
    if (next === shown[0]) early.push(shown.shift()!);
    else late.unshift(shown.pop()!);
  }
  return {
    userMessages: [...(first ? [first] : []), ...early, ...late],
    omittedUserMessages: shown.length + source.dropped,
    compactionSummary: summary,
    latestAgentMessage: agent,
  };
}

export type ReadSessionText = (
  options: IssueReadOptions,
) => Promise<IssueTextBatch>;

const READ_DEADLINE_MS = 3_500;
/** Bounded working data; a restart reads again from the start. */
const RETAINED_SESSIONS = 32;

export function createSessionScopeRead(deps: {
  /** The harness's own bounded text reader, or nothing when it has none. */
  textReader(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<ReadSessionText | undefined>;
  /** Serves the other harnesses, from the end of the conversation only. */
  conversation(
    sessionId: string,
    query: ConversationReadQuery,
    signal?: AbortSignal,
  ): Promise<ApiConversation>;
}) {
  const readings = new Map<string, ScopeReading>();
  const active = new Map<
    string,
    Promise<({ reading: ScopeReading } & ScopeProgress) | undefined>
  >();
  // A coordinator asks about many sessions at once; each read parses its file.
  const reads = new BoundedAdmission({
    running: 2,
    waiting: 64,
    perOwner: Number.POSITIVE_INFINITY,
  });

  const advance = async (sessionId: string) => {
    const signal = AbortSignal.timeout(READ_DEADLINE_MS);
    const release = await reads.acquire("scope", signal);
    if (typeof release === "string")
      throw new CoreApiError(
        "conversation_unavailable",
        "Too many session scopes are being read; ask again",
        503,
      );
    try {
      const read = await deps.textReader(sessionId, signal);
      if (!read) return undefined;
      const reading = readings.get(sessionId) ?? new ScopeReading();
      readings.delete(sessionId);
      readings.set(sessionId, reading);
      if (readings.size > RETAINED_SESSIONS)
        readings.delete(readings.keys().next().value!);
      let atEnd = false;
      let complete = false;
      while (!atEnd && !signal.aborted) {
        try {
          const batch = await read({
            cursor: reading.cursor,
            signal,
            scope: true,
          });
          reading.add(batch);
          atEnd = batch.done;
          complete = batch.done && !batch.unfinished;
        } catch (error) {
          if (signal.aborted) break;
          // A compressed rollout, for one, has no bounded text reader.
          readings.delete(sessionId);
          getLogger().warn(
            { event: "session_scope_text_unavailable", sessionId, error },
            "SCOPE: reading the recent conversation instead of the transcript",
          );
          return undefined;
        }
      }
      return { reading, atEnd, complete };
    } finally {
      release();
    }
  };

  return async (
    sessionId: string,
    query: SessionScopeQuery,
    signal?: AbortSignal,
  ): Promise<SessionScopeText> => {
    signal?.throwIfAborted();
    const maxChars = Math.min(
      MAX_CHARS,
      Math.max(MIN_CHARS, Number(query.maxChars ?? DEFAULT_CHARS)),
    );
    let running = active.get(sessionId);
    if (!running) {
      running = advance(sessionId).finally(() => active.delete(sessionId));
      active.set(sessionId, running);
    }
    // The read goes on for others, and for this session's next request.
    const result = await untilAborted(running, signal);
    if (result) return result.reading.view(maxChars, result);
    return scopeOfConversation(
      await deps.conversation(
        sessionId,
        { maxMessages: "100", tailCompactions: "20" },
        signal,
      ),
      maxChars,
    );
  };
}

function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", stop));
  });
}

function scopeOfConversation(
  conversation: ApiConversation,
  maxChars: number,
): SessionScopeText {
  const reading = new ScopeReading();
  reading.add({
    cursor: "",
    messages: conversation.messages.map((message) => ({
      id: message.id,
      role: message.role === "user" ? "user" : "assistant",
      timestamp: message.createdAt ?? undefined,
      text: message.content
        .flatMap((content) => (content.kind === "text" ? [content.text] : []))
        .join("\n"),
    })),
  });
  const { coverage } = conversation;
  return reading.view(maxChars, {
    atEnd: true,
    complete:
      coverage.completeForRequest &&
      !coverage.earlierInScope &&
      coverage.earlierOutsideScope === "no",
  });
}
