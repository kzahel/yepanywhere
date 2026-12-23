import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import type { z } from "zod";
import { defineTool } from "./defineTool";
import {
  type SubagentLaunch,
  SubagentLaunchRequest,
  SubagentLaunchResult,
  SubagentLaunchRow,
  launchName,
} from "./SubagentLaunchRow";
import { toolDisplayContracts } from "./toolDisplayContracts";

type SpawnAgentInput = z.output<typeof toolDisplayContracts.spawn_agent.input>;
type SpawnAgentResult = z.output<
  typeof toolDisplayContracts.spawn_agent.result
>;

/** Antigravity's own acknowledgement, before the server names the child. */
const ACKNOWLEDGEMENT = "Created the following subagent";

/** Codex, Antigravity's invoke_subagent and Grok's spawn_subagent. */
function spawnLaunch(
  input: SpawnAgentInput | undefined,
  result?: SpawnAgentResult,
  isError = false,
): SubagentLaunch {
  const report = typeof result === "object" ? result : undefined;
  const text = typeof result === "string" ? result.trim() : "";
  const launch: SubagentLaunch = {
    name: input?.description ?? input?.task ?? input?.objective,
    taskName: report?.task_name ?? input?.task_name,
    nickname: report?.nickname,
    prompt: input?.message ?? input?.prompt,
    agentType:
      input?.agent_type ??
      input?.subagent_type ??
      input?.agent_role ??
      input?.role,
    model: input?.model,
    childId: report?.agentId,
  };
  // Codex refuses a launch in plain words, without marking the call failed.
  if (isError || (text && !text.startsWith(ACKNOWLEDGEMENT)))
    return { ...launch, outcome: "failed", reason: text || report?.text };
  return report?.text
    ? { ...launch, answer: [{ type: "text", text: report.text }] }
    : launch;
}

export const spawnAgentRenderer = defineTool(toolDisplayContracts.spawn_agent, {
  tool: "spawn_agent",
  displayName: "Spawn agent",
  pendingDisplayName: "Spawning agent",

  renderToolUse(input) {
    return <SubagentLaunchRequest launch={spawnLaunch(input)} />;
  },

  renderToolResult(result, isError, _context, input) {
    return (
      <SubagentLaunchResult launch={spawnLaunch(input, result, isError)} />
    );
  },

  getUseSummary(input) {
    return launchName(spawnLaunch(input)) ?? "Agent";
  },

  getResultSummary(result, isError, input) {
    const launch = spawnLaunch(input, result, isError);
    const name = launchName(launch) ?? "Agent";
    return `${name} · ${launch.outcome === "failed" ? "failed" : "launched"}`;
  },

  renderInline(input, result, isError, status, context) {
    return (
      <SubagentLaunchRow
        launch={spawnLaunch(input, result, isError)}
        status={status satisfies ToolCallItem["status"]}
        toolUseId={context.toolUseId}
      />
    );
  },
});
