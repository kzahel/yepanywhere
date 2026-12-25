import type { InputRequest, ProjectBossReport } from "@yep-anywhere/shared";
import type { BusEvent } from "../watcher/EventBus.js";

const MAX_ASK_TEXT = 300;

/** One approval or question that holds up a session. */
export interface PendingAsk {
  sessionId: string;
  requestId?: string;
  since: number;
  /** What it asks, on one line. */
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
export function describeAsk(request: InputRequest): string {
  const input = request.toolInput as Record<string, unknown> | undefined;
  if (request.type !== "tool-approval") {
    const questions = Array.isArray(input?.questions)
      ? input.questions.flatMap((entry: unknown) =>
          typeof (entry as { question?: unknown } | null)?.question === "string"
            ? [(entry as { question: string }).question]
            : [],
        )
      : [];
    return `asks: ${oneLine(questions.join(" / ") || request.prompt)}`;
  }
  const subject =
    typeof input?.command === "string"
      ? input.command
      : input && Object.keys(input).length
        ? JSON.stringify(input)
        : request.prompt;
  return `needs approval for ${oneLine(`${request.toolName ?? "a tool"}: ${subject}`)}`;
}

/** Follows every session's turns and asks from this server's events. */
export class SessionTurns {
  private readonly active = new Set<string>();
  private readonly outcomes = new Map<string, TurnOutcome>();
  private readonly asks = new Map<string, PendingAsk>();

  constructor(private readonly deps: SessionTurnsDeps) {}

  ask(sessionId: string): PendingAsk | undefined {
    return this.asks.get(sessionId);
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
    }
  }

  private expect(sessionId: string, outcome: TurnOutcome): void {
    if (this.active.has(sessionId)) this.outcomes.set(sessionId, outcome);
  }

  private working(sessionId: string, waiting: boolean): void {
    if (!this.active.has(sessionId)) {
      this.active.add(sessionId);
      this.outcomes.delete(sessionId);
      this.deps.turnStarted(sessionId);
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
    this.deps.turnEnded(sessionId, outcome);
  }
}
