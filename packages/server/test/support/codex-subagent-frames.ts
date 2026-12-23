/**
 * Codex app-server notifications around subagents, with the shapes and the
 * order recorded on 2026-12-23 from codex-cli 0.179.0 with a scripted model
 * (topics/provider-wait-and-background-work.evidence.md). Ids are synthetic.
 */
export const ROOT = "root-thread";
const startedAtMs = Date.parse("2026-12-23T10:00:00.000Z");

export const status = (
  threadId: string,
  type: "active" | "idle" | "systemError" | "notLoaded",
) => ({
  method: "thread/status/changed",
  params: {
    threadId,
    status: type === "active" ? { type, activeFlags: [] } : { type },
  },
});

export const turnStarted = (threadId: string, id: string) => ({
  method: "turn/started",
  params: { threadId, turn: { id, status: "inProgress", error: null } },
});

export const turnCompleted = (
  threadId: string,
  id: string,
  outcome: "completed" | "failed" | "interrupted" = "completed",
) => ({
  method: "turn/completed",
  params: { threadId, turn: { id, status: outcome } },
});

export const item = (
  phase: "started" | "completed",
  threadId: string,
  value: Record<string, unknown>,
) => ({
  method: `item/${phase}`,
  params: { threadId, turnId: "root-turn", startedAtMs, item: value },
});

export const MODEL = "gpt-test";

/** Codex sends each activity as an item that starts and completes at once. */
export const activity = (
  kind: "started" | "interacted" | "interrupted" | "completed",
  name: string,
  options: { reporter?: string; path?: string; turn?: string } = {},
) => {
  const value = {
    type: "subAgentActivity",
    id: options.turn
      ? `subagent-completed-${options.turn}`
      : `call-${kind}-${name}`,
    kind,
    agentThreadId: name,
    agentPath: options.path ?? `/root/${name}`,
    // Codex names the resolved model at creation only.
    model: kind === "started" ? MODEL : null,
    reasoningEffort: null,
  };
  const reporter = options.reporter ?? ROOT;
  return [item("started", reporter, value), item("completed", reporter, value)];
};

/** A child is named, reports idle once, and only then starts its turn. */
export const spawned = (name: string, turn = `${name}-turn-1`) => [
  ...activity("started", name),
  status(name, "idle"),
  status(name, "active"),
  turnStarted(name, turn),
];

/** A successful child: its own thread ends first, then the parent hears. */
export const succeeded = (name: string, turn = `${name}-turn-1`) => [
  status(name, "idle"),
  turnCompleted(name, turn),
  ...activity("completed", name, { turn }),
];

/** A failed child is never reported on the parent's thread. */
export const failed = (name: string, turn = `${name}-turn-1`) => [
  status(name, "systemError"),
  turnCompleted(name, turn, "failed"),
];
