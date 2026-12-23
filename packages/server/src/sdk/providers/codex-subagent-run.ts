import type { ProviderSubagentState } from "@yep-anywhere/shared/provider-child-status";

/** How a run ended; `settled` when nothing said how. */
export type RunOutcome = Exclude<ProviderSubagentState["status"], "running">;

/** Turns remembered per thread to recognize a repeated start. */
const PAST_TURN_LIMIT = 16;

/** The latest run of a Codex subagent thread. */
export interface SubagentRun {
  /** Identity of the run, from the moment it opens. Zero before any. */
  readonly run: number;
  /** The run's turn. Unknown until the thread's own `turn/started`. */
  readonly turnId?: string;
  /**
   * `none`: no run is known. `launched`: a parent started the thread, which
   * has not reported a turn. `finishing`: it went idle, and the completion
   * that says how the turn went is due.
   */
  readonly phase: "none" | "launched" | "running" | "finishing" | "ended";
  /** Read only when `ended`. */
  readonly outcome: RunOutcome;
  /** Turns of earlier runs, latest last. */
  readonly pastTurns: readonly string[];
}

export type SubagentRunEvent =
  /** A parent reports that it started the thread. */
  | { type: "launched" }
  /** The thread's status, as it announced it. */
  | { type: "active" | "idle" | "systemError" }
  /** The thread is known to have stopped, without saying how. */
  | { type: "stopped" }
  | { type: "turnStarted"; turnId: string }
  /** From the thread itself, or from the parent for a turn it names. */
  | { type: "turnEnded"; turnId: string; outcome: RunOutcome };

export const NO_RUN: SubagentRun = {
  run: 0,
  phase: "none",
  outcome: "settled",
  pastTurns: [],
};

export function isRunning({ phase }: SubagentRun): boolean {
  return phase === "launched" || phase === "running" || phase === "finishing";
}

/**
 * Advance a thread by one piece of evidence; the same object means that it
 * changed nothing.
 *
 * Evidence that names a turn counts only for the run known to have that turn.
 * While the current run's turn is unknown, another turn's end proves nothing
 * about it, and neither does a turn of an earlier run.
 */
export function advanceRun(
  current: SubagentRun,
  event: SubagentRunEvent,
): SubagentRun {
  switch (event.type) {
    case "launched":
      return current.phase === "none" ? open(current, "launched") : current;

    case "active":
      if (current.phase === "running") return current;
      return current.phase === "launched"
        ? { ...current, phase: "running" }
        : open(current, "running");

    case "idle":
      // A new thread is idle before its first turn, which ends nothing.
      if (current.phase !== "running") return current;
      return current.turnId
        ? { ...current, phase: "finishing" }
        : end(current, "settled");

    case "systemError":
      // An error can precede more of the same turn, whose completion follows.
      return isRunning(current) && !current.turnId
        ? end(current, "settled")
        : current;

    case "stopped":
      return isRunning(current) ? end(current, "settled") : current;

    case "turnStarted": {
      const { turnId } = event;
      if (turnId === current.turnId || current.pastTurns.includes(turnId))
        return current;
      return isRunning(current) && !current.turnId
        ? { ...current, phase: "running", turnId }
        : open(current, "running", turnId);
    }

    case "turnEnded":
      if (event.turnId === current.turnId)
        return isRunning(current) || current.outcome === "settled"
          ? end(current, event.outcome)
          : current;
      // The thread had a turn after all, so its next idle is not its first.
      return current.phase === "launched"
        ? { ...current, phase: "running" }
        : current;
  }
}

function open(
  { run, turnId: previous, pastTurns }: SubagentRun,
  phase: "launched" | "running",
  turnId?: string,
): SubagentRun {
  return {
    run: run + 1,
    turnId,
    phase,
    outcome: "settled",
    pastTurns: previous
      ? [...pastTurns, previous].slice(-PAST_TURN_LIMIT)
      : pastTurns,
  };
}

function end(current: SubagentRun, outcome: RunOutcome): SubagentRun {
  return current.phase === "ended" && current.outcome === outcome
    ? current
    : { ...current, phase: "ended", outcome };
}
