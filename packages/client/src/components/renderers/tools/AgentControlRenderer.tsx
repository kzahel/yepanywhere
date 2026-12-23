import type { z } from "zod";
import { useSubagentLaunches } from "../../../contexts/SubagentLaunchContext";
import { agentPathName } from "../../../lib/subagentLaunch";
import styles from "./AgentControlRenderer.module.css";
import { defineTool } from "./defineTool";
import { toolDisplayContracts } from "./toolDisplayContracts";

type AgentControlInput = z.output<
  typeof toolDisplayContracts.send_message.input
>;
type AgentControlResult = z.output<
  typeof toolDisplayContracts.send_message.result
>;

/** Older Codex named a child by its thread id, which no reader recognizes. */
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}$/i;

/** Codex's words for a child's state, where they would not read well. */
const STATE_WORDS: Readonly<Record<string, string>> = {
  pending_init: "starting",
  errored: "failed",
  shutdown: "closed",
  not_found: "not found",
};
const stateWord = (state: string) => STATE_WORDS[state] ?? state;
const isActive = (state: string) =>
  state === "running" || state === "pending_init";

function countStates(states: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const state of states)
    counts.set(stateWord(state), (counts.get(stateWord(state)) ?? 0) + 1);
  return [...counts].map(([word, count]) => `${count} ${word}`).join(", ");
}

/** Whom the call addresses. Without `titleOf`, only the call can tell. */
function targetName(
  { target, id, ids, targets, path_prefix }: AgentControlInput,
  titleOf: (threadId: string) => string | undefined = () => undefined,
): string {
  const addressed = [target, id, ...(targets ?? []), ...(ids ?? [])].filter(
    (value): value is string => Boolean(value),
  );
  if (addressed.length === 0)
    return path_prefix ? `subagents of ${path_prefix}` : "subagents";
  const names = addressed.map((address) => {
    // A child addresses the agent that launched it by the root path.
    if (address === "/root") return "the main agent";
    return THREAD_ID.test(address)
      ? titleOf(address)
      : (agentPathName(address) ?? address);
  });
  const known = names.filter((name) => name !== undefined);
  const unnamed = names.length - known.length;
  if (unnamed > 0)
    known.push(unnamed === 1 ? "a subagent" : `${unnamed} subagents`);
  return known.join(", ");
}

/**
 * Whether the call did what its past tense says. Codex refuses in plain words
 * without marking the call failed, and answers a call that found nothing to
 * act on like any other.
 */
function tookEffect(
  tool: AgentControlTool,
  result: AgentControlResult | undefined,
  isError: boolean,
): boolean {
  if (isError || result?.refusal) return false;
  const { previous_status: before, status = [] } = result ?? {};
  if (before === "not_found" || status.includes("not_found")) return false;
  if (tool === "resume_agent") return !status.includes("errored");
  return tool !== "interrupt_agent" || !before || isActive(before);
}

/** What the reader could not guess from the verb and the name. */
function resultNote(
  tool: AgentControlTool,
  result: AgentControlResult,
  isError: boolean,
): string | undefined {
  const { refusal, message, previous_status: before, status, agents } = result;
  if (refusal) return refusal;
  if (isError) return message?.trim() || "failed";
  if (agents) return countStates(agents.map((a) => a.agent_status)) || "none";
  if (before) {
    if (before === "not_found") return stateWord(before);
    if (tool !== "interrupt_agent") return `was ${stateWord(before)}`;
    return isActive(before) ? undefined : `already ${stateWord(before)}`;
  }
  if (result.timed_out) return "timed out";
  if (status?.length)
    return status.length === 1 ? stateWord(status[0]!) : countStates(status);
  // A clamped timeout adds a paragraph. "Wait completed." repeats the row.
  const [sentence = ""] = message?.trim().split("\n") ?? [];
  if (sentence === "Wait completed.") return undefined;
  return sentence === "Wait interrupted by new input."
    ? "interrupted by new input"
    : sentence || undefined;
}

function AgentControlSummary({
  input,
  note,
}: {
  input: AgentControlInput;
  note?: string;
}) {
  const { children } = useSubagentLaunches();
  const name = targetName(
    input,
    (threadId) => children.find((child) => child.id === threadId)?.title,
  );
  const text = note ? `${name} · ${note}` : name;
  return (
    <span className={styles.summary} title={text}>
      {text}
    </span>
  );
}

type AgentControlTool =
  | "send_message"
  | "followup_task"
  | "wait_agent"
  | "interrupt_agent"
  | "stop_agent"
  | "close_agent"
  | "resume_agent"
  | "list_agents";

function agentControl<const T extends AgentControlTool>(
  tool: T,
  verbs: { request: string; doing: string; done: string },
) {
  return defineTool(toolDisplayContracts[tool], {
    tool,
    displayName: verbs.done,
    pendingDisplayName: verbs.doing,
    summarizesPendingCall: true,

    // Only a call that took effect did what the past tense says.
    displayNameForCall(_input, status, result, isError = false) {
      if (status === "pending") return verbs.doing;
      return status === "complete" && tookEffect(tool, result, isError)
        ? verbs.done
        : verbs.request;
    },

    renderToolUse(input) {
      return (
        <>
          <AgentControlSummary input={input} />
          {input.message && (
            <pre className={styles.message}>{input.message}</pre>
          )}
        </>
      );
    },

    renderToolResult(result, isError, _context, input) {
      const note = resultNote(tool, result, isError);
      if (!input?.message && !result.refusal)
        return <AgentControlSummary input={input ?? {}} note={note} />;
      return (
        <>
          {input?.message && (
            <pre className={styles.message}>{input.message}</pre>
          )}
          {note && <pre className={styles.message}>{note}</pre>}
        </>
      );
    },

    getUseSummary: (input) => targetName(input),

    getResultSummary(result, isError, input) {
      const note = resultNote(tool, result, isError);
      const name = targetName(input ?? {});
      return note ? `${name} · ${note}` : name;
    },

    // With no message or refusal to read, the line already says everything.
    renderInteractiveSummary(input, result, isError) {
      if (input.message || result?.refusal) return null;
      const note = result && resultNote(tool, result, isError);
      return <AgentControlSummary input={input} note={note} />;
    },
  });
}

/** Codex's calls to children it already launched. */
export const agentControlRenderers = {
  send_message: agentControl("send_message", {
    request: "Message",
    doing: "Messaging",
    done: "Messaged",
  }),
  followup_task: agentControl("followup_task", {
    request: "Follow up with",
    doing: "Following up with",
    done: "Followed up with",
  }),
  wait_agent: agentControl("wait_agent", {
    request: "Wait for",
    doing: "Waiting for",
    done: "Waited for",
  }),
  interrupt_agent: agentControl("interrupt_agent", {
    request: "Interrupt",
    doing: "Interrupting",
    done: "Interrupted",
  }),
  stop_agent: agentControl("stop_agent", {
    request: "Stop",
    doing: "Stopping",
    done: "Stopped",
  }),
  close_agent: agentControl("close_agent", {
    request: "Close",
    doing: "Closing",
    done: "Closed",
  }),
  resume_agent: agentControl("resume_agent", {
    request: "Resume",
    doing: "Resuming",
    done: "Resumed",
  }),
  list_agents: agentControl("list_agents", {
    request: "List",
    doing: "Listing",
    done: "Listed",
  }),
};
