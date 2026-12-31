import type { InputRequest, ProjectBossReport } from "@yep-anywhere/shared";
import {
  askPointer,
  formatAskPointers,
  requestPointer,
} from "@yep-anywhere/shared/transcript/askPointers";
import {
  openBlockingAsks,
  yaAskKey,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import {
  latestOpenDone,
  type YaDoneScope,
  yaDoneKey,
} from "@yep-anywhere/shared/transcript/yaDoneBlocks";
import type { BusEvent, SessionUpdatedEvent } from "../watcher/EventBus.js";

const MAX_ASK_TEXT = 300;

/** One approval or question that holds up a session. */
export interface PendingAsk {
  sessionId: string;
  requestId?: string;
  since: number;
  /** What it asks, on one line, and where each question is. */
  text: string;
}

export type TurnOutcome = Pick<ProjectBossReport, "outcome" | "detail">;

interface SessionTurnsDeps {
  pendingRequest(sessionId: string): InputRequest | null | undefined;
  /** An ask began, changed or was settled. */
  askChanged(sessionId: string): void;
  /** A turn seen to start is over. */
  turnEnded(sessionId: string, outcome: TurnOutcome): void;
  turnStarted(sessionId: string): void;
}

const oneLine = (text: string) =>
  text.replace(/\s+/g, " ").trim().slice(0, MAX_ASK_TEXT);

/** What a request asks, short enough for a list. */
function describeAsk(request: InputRequest): string {
  const input = request.toolInput as Record<string, unknown> | undefined;
  if (request.type !== "tool-approval") {
    const questions = Array.isArray(input?.questions)
      ? input.questions.flatMap((entry: unknown) =>
          typeof (entry as { question?: unknown } | null)?.question === "string"
            ? [(entry as { question: string }).question]
            : [],
        )
      : [];
    return `asks: ${oneLine(questions.join(" / ") || request.prompt)}${formatAskPointers([requestPointer(request.id)])}`;
  }
  const subject =
    typeof input?.command === "string"
      ? input.command
      : input && Object.keys(input).length
        ? JSON.stringify(input)
        : request.prompt;
  return `needs approval for ${oneLine(`${request.toolName ?? "a tool"}: ${subject}`)}`;
}

type Preview = NonNullable<
  SessionUpdatedEvent["asyncQuestions"]
>["questions"][number];

/** One formal `[YA-DONE]` completion signal emitted by a session's latest turn. */
export interface PendingDone extends PendingAsk {
  scope: YaDoneScope;
  summary: string;
}

/** Questions in a session's text, told of as one, with the key of each. */
interface TextAsk extends PendingAsk {
  keys: ReadonlySet<string>;
}

/**
 * `known` while nothing new is asked, so that whoever was told of it stays
 * told when one of several questions is answered.
 */
function textAsk(
  sessionId: string,
  label: string,
  questions: readonly Preview[],
  known: TextAsk | undefined,
): TextAsk | undefined {
  if (!questions.length) return undefined;
  const keys = new Set(questions.map(yaAskKey));
  const text = `${label}: ${oneLine(questions.map(({ title }) => title).join(" / "))}${formatAskPointers(questions.map(askPointer))}`;
  if (known && [...keys].every((key) => known.keys.has(key)))
    return Object.assign(known, { keys, text });
  return {
    sessionId,
    requestId: [...keys].join(" "),
    // Preserve the earliest open ask's deadline so repeated asks never push wakes out forever.
    since: known ? known.since : Date.now(),
    text,
    keys,
  };
}

/** Follows every session's turns and asks from this server's events. */
export class SessionTurns {
  private readonly active = new Set<string>();
  private readonly outcomes = new Map<string, TurnOutcome>();
  private readonly asks = new Map<string, PendingAsk>();
  /** Blocking questions in a session's text. */
  private readonly textAsks = new Map<string, TextAsk>();
  /** Sessions that work again since; the next update says what still stands. */
  private readonly resumed = new Set<string>();
  /** Questions a session goes on without an answer to. */
  private readonly asyncAsks = new Map<string, TextAsk>();
  /** Formal `[YA-DONE]` completion signals from the session's latest turn. */
  private readonly dones = new Map<string, PendingDone>();
  /** Completion keys invalidated by a resumed turn until a newer block arrives. */
  private readonly invalidatedDones = new Map<string, string>();

  constructor(private readonly deps: SessionTurnsDeps) {}

  /** What holds the session up. */
  ask(sessionId: string): PendingAsk | undefined {
    return (
      this.asks.get(sessionId) ??
      (this.resumed.has(sessionId) ? undefined : this.textAsks.get(sessionId))
    );
  }

  /** What the session would like answered while it goes on. */
  asyncAsk(sessionId: string): PendingAsk | undefined {
    return this.asyncAsks.get(sessionId);
  }

  /** Formal `[YA-DONE]` signal from the latest ended turn. */
  done(sessionId: string): PendingDone | undefined {
    return this.active.has(sessionId) || this.resumed.has(sessionId)
      ? undefined
      : this.dones.get(sessionId);
  }

  observe(event: BusEvent): void {
    switch (event.type) {
      case "process-state-changed":
        if (event.activity === "idle") this.ended(event.sessionId);
        else this.working(event.sessionId, event.activity === "waiting-input");
        break;
      case "provider-runtime-status-changed":
        if (event.providerRuntimeStatus?.kind === "terminal")
          this.expect(event.sessionId, {
            outcome: "failed",
            detail: oneLine(event.providerRuntimeStatus.message),
          });
        // It recovered, or is trying to.
        else if (this.outcomes.get(event.sessionId)?.outcome === "failed")
          this.outcomes.delete(event.sessionId);
        break;
      case "session-stop-requested":
        this.expect(event.sessionId, { outcome: "stopped" });
        break;
      case "session-aborted":
        this.expect(event.sessionId, { outcome: "stopped" });
        this.ended(event.sessionId);
        break;
      case "process-terminated":
        this.expect(event.sessionId, {
          outcome: "failed",
          detail: oneLine(event.reason),
        });
        this.ended(event.sessionId);
        break;
      case "session-updated":
        this.asked(event);
        break;
    }
  }

  private asked({ sessionId, asyncQuestions }: SessionUpdatedEvent): void {
    if (!asyncQuestions) return;
    const { questions } = asyncQuestions;
    const tracked = this.asyncAsks.get(sessionId);
    const changed = [
      this.resumed.delete(sessionId),
      this.remember(
        this.textAsks,
        sessionId,
        "asks",
        openBlockingAsks(asyncQuestions),
      ),
      this.remember(
        this.asyncAsks,
        sessionId,
        "async ask",
        // One from before the user's latest message is no news.
        questions.filter(
          (question) =>
            question.mode !== "blocking" &&
            (question.age === 0 || tracked?.keys.has(yaAskKey(question))),
        ),
      ),
      this.rememberDone(sessionId, latestOpenDone(asyncQuestions)),
    ];
    if (changed.includes(true)) this.deps.askChanged(sessionId);
  }

  private rememberDone(
    sessionId: string,
    latest: ReturnType<typeof latestOpenDone>,
  ): boolean {
    const known = this.dones.get(sessionId);
    if (!latest) {
      this.invalidatedDones.delete(sessionId);
      return this.dones.delete(sessionId);
    }
    const requestId = yaDoneKey(latest);
    if (this.invalidatedDones.get(sessionId) === requestId) return false;
    this.invalidatedDones.delete(sessionId);
    const summary = oneLine(latest.summary);
    const text = `${latest.scope === "all" ? "Task" : "Step"} complete${summary && ` — ${summary}`}`;
    if (known && known.requestId === requestId && known.summary === summary)
      return false;
    this.dones.delete(sessionId);
    this.dones.set(sessionId, {
      sessionId,
      requestId,
      scope: latest.scope,
      summary,
      since: known?.requestId === requestId ? known.since : Date.now(),
      text,
    });
    if (this.dones.size > 500) {
      const oldest = this.dones.keys().next().value;
      if (oldest !== undefined) this.dones.delete(oldest);
    }
    return !this.active.has(sessionId);
  }

  private remember(
    asks: Map<string, TextAsk>,
    sessionId: string,
    label: string,
    questions: readonly Preview[],
  ): boolean {
    const known = asks.get(sessionId);
    const ask = textAsk(sessionId, label, questions, known);
    if (ask) asks.set(sessionId, ask);
    else asks.delete(sessionId);
    return ask !== known;
  }

  private expect(sessionId: string, outcome: TurnOutcome): void {
    if (this.active.has(sessionId)) this.outcomes.set(sessionId, outcome);
  }

  private working(sessionId: string, waiting: boolean): void {
    if (!this.active.has(sessionId)) {
      this.active.add(sessionId);
      this.outcomes.delete(sessionId);
      this.deps.turnStarted(sessionId);
      const prevDone = this.dones.get(sessionId);
      if (prevDone?.requestId) {
        this.invalidatedDones.delete(sessionId);
        this.invalidatedDones.set(sessionId, prevDone.requestId);
        if (this.invalidatedDones.size > 500) {
          const oldest = this.invalidatedDones.keys().next().value;
          if (oldest !== undefined) this.invalidatedDones.delete(oldest);
        }
        this.dones.delete(sessionId);
      }
      if (this.textAsks.has(sessionId) || prevDone) {
        this.resumed.add(sessionId);
        this.deps.askChanged(sessionId);
      }
    }
    if (!waiting) {
      this.settled(sessionId);
      return;
    }
    const request = this.deps.pendingRequest(sessionId);
    const known = this.asks.get(sessionId);
    if (known && known.requestId === request?.id) return;
    this.asks.set(sessionId, {
      sessionId,
      requestId: request?.id,
      since: Date.now(),
      text: request ? describeAsk(request) : "waits for the user",
    });
    this.deps.askChanged(sessionId);
  }

  private settled(sessionId: string): void {
    if (this.asks.delete(sessionId)) this.deps.askChanged(sessionId);
  }

  private ended(sessionId: string): void {
    this.settled(sessionId);
    if (!this.active.delete(sessionId)) return;
    const outcome = this.outcomes.get(sessionId) ?? { outcome: "ended" };
    this.outcomes.delete(sessionId);
    const done = this.dones.get(sessionId);
    if (done) {
      if (outcome.outcome === "ended") {
        // Start the settle clock once the turn actually finishes.
        done.since = Date.now();
        this.resumed.delete(sessionId);
        this.deps.askChanged(sessionId);
      } else {
        this.dones.delete(sessionId);
        this.deps.askChanged(sessionId);
      }
    }
    this.deps.turnEnded(sessionId, outcome);
  }
}
