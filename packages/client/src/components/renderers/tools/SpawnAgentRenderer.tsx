import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import { defineTool } from "./defineTool";
import {
  SubagentLaunchRequest,
  SubagentLaunchResult,
  SubagentLaunchRow,
} from "./SubagentLaunchRow";
import { launchName, spawnLaunch } from "./subagentLaunchCall";
import { toolDisplayContracts } from "./toolDisplayContracts";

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
    return launch.outcome === "failed" ? `${name} · failed` : name;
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
