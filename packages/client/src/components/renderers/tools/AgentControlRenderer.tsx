import type { z } from "zod";
import { useLaunchedChild } from "../../../contexts/SubagentLaunchContext";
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

function targetIds(input: AgentControlInput): string[] {
  const { target, id, ids, targets } = input;
  return [target, id, ...(targets ?? []), ...(ids ?? [])].filter(
    (value): value is string => Boolean(value),
  );
}

/** Whom the call addresses, without needing anything but the call. */
function targetName(input: AgentControlInput): string {
  const targets = targetIds(input);
  if (targets.length === 0) return "subagents";
  return targets
    .map((target) => {
      // A child addresses the agent that launched it by the root path.
      if (target === "/root") return "the main agent";
      if (THREAD_ID.test(target)) return "a subagent";
      return agentPathName(target) ?? target;
    })
    .join(", ");
}

/** What the reader could not guess from the verb and the name. */
function resultNote(
  tool: string,
  result: AgentControlResult,
  isError: boolean,
): string | undefined {
  if (result.timed_out) return "timed out";
  // "Wait completed." repeats the row; other tools answer only to refuse.
  if (tool === "wait_agent" && result.timed_out === false && !isError)
    return undefined;
  return result.message?.trim() || (isError ? "failed" : undefined);
}

function AgentControlSummary({
  input,
  note,
}: {
  input: AgentControlInput;
  note?: string;
}) {
  const [target, ...others] = targetIds(input);
  const child = useLaunchedChild({
    childId: target && THREAD_ID.test(target) ? target : undefined,
  });
  const name =
    child?.title && others.length === 0 ? child.title : targetName(input);
  const text = note ? `${name} · ${note}` : name;
  return (
    <span className={styles.summary} title={text}>
      {text}
    </span>
  );
}

function agentControl<
  const T extends
    | "send_message"
    | "followup_task"
    | "wait_agent"
    | "interrupt_agent"
    | "close_agent"
    | "list_agents",
>(tool: T, verbs: { request: string; doing: string; done: string }) {
  return defineTool(toolDisplayContracts[tool], {
    tool,
    displayName: verbs.done,
    pendingDisplayName: verbs.doing,

    // Only a completed call did what the past tense says.
    displayNameForCall(_input, status) {
      if (status === "pending") return verbs.doing;
      return status === "complete" ? verbs.done : verbs.request;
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
      if (!input?.message)
        return <AgentControlSummary input={input ?? {}} note={note} />;
      return (
        <>
          <pre className={styles.message}>{input.message}</pre>
          {note && <pre className={styles.message}>{note}</pre>}
        </>
      );
    },

    getUseSummary: targetName,

    getResultSummary(result, isError, input) {
      const note = resultNote(tool, result, isError);
      const name = input ? targetName(input) : "subagents";
      return note ? `${name} · ${note}` : name;
    },

    // With no message to read, the line already says everything.
    renderInteractiveSummary(input, result, isError) {
      if (input.message) return null;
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
  close_agent: agentControl("close_agent", {
    request: "Close",
    doing: "Closing",
    done: "Closed",
  }),
  list_agents: agentControl("list_agents", {
    request: "List",
    doing: "Listing",
    done: "Listed",
  }),
};
