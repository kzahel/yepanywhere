import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import { useEffect, useMemo } from "react";
import { useSchemaValidationContext } from "../../../contexts/SchemaValidationContext";
import { validateToolResult } from "../../../lib/validateToolResult";
import { SchemaWarning } from "../../SchemaWarning";
import { defineTool } from "./defineTool";
import {
  type SubagentLaunch,
  SubagentLaunchRequest,
  SubagentLaunchResult,
  SubagentLaunchRow,
  launchName,
} from "./SubagentLaunchRow";
import { toolDisplayContracts } from "./toolDisplayContracts";
import type { TaskInput, TaskResult } from "./types";

/** Claude's Task/Agent, and OpenCode's task. */
function taskLaunch(
  input: TaskInput | undefined,
  result?: TaskResult,
  isError = false,
): SubagentLaunch {
  const request: SubagentLaunch = {
    name: input?.description,
    prompt: input?.prompt,
    agentType: input?.subagent_type,
    model: input?.model,
  };
  if (!result) return { ...request, outcome: isError ? "failed" : undefined };
  const report = "agentId" in result ? result : undefined;
  const launch: SubagentLaunch = {
    ...request,
    agentType: report?.agentType ?? request.agentType,
    model: report?.resolvedModel ?? request.model,
    childId: report?.agentId,
    durationMs: report?.totalDurationMs,
    tokens: report?.totalTokens,
  };
  if (isError) {
    // A refusal arrives as one text block with the provider's words.
    const reason = result.content?.find((block) => block.text)?.text;
    return { ...launch, outcome: "failed", reason };
  }
  // A background launch answers at once: nothing is known of its outcome.
  if (result.status === "async_launched") return launch;
  return {
    ...launch,
    outcome: result.status,
    answer: result.content?.filter(
      (block) => block.type !== "text" || block.text?.trim(),
    ),
  };
}

/** Developer aid: marks a result that no longer matches the SDK's schema. */
function TaskSchemaWarning({ result }: { result: TaskResult | undefined }) {
  const { enabled, isToolIgnored, reportValidationError } =
    useSchemaValidationContext();
  const errors = useMemo(
    () =>
      enabled && result ? validateToolResult("Task", result).errors : undefined,
    [enabled, result],
  );
  useEffect(() => {
    if (errors) reportValidationError("Task", errors);
  }, [errors, reportValidationError]);
  return errors && !isToolIgnored("Task") ? (
    <SchemaWarning toolName="Task" errors={errors} />
  ) : null;
}

function resultWord(status: TaskResult["status"]): string {
  return status === "async_launched" ? "launched" : status;
}

export const taskRenderer = defineTool(toolDisplayContracts.Task, {
  tool: "Task",

  renderToolUse(input) {
    return <SubagentLaunchRequest launch={taskLaunch(input)} />;
  },

  renderToolResult(result, isError, _context, input) {
    return <SubagentLaunchResult launch={taskLaunch(input, result, isError)} />;
  },

  getUseSummary(input) {
    return launchName(taskLaunch(input)) ?? "Agent";
  },

  getResultSummary(result, isError, input) {
    const name = launchName(taskLaunch(input));
    const outcome = isError ? "failed" : resultWord(result.status);
    return name ? `${name} · ${outcome}` : outcome;
  },

  renderInline(input, result, isError, status, context) {
    return (
      <SubagentLaunchRow
        launch={taskLaunch(input, result, isError)}
        status={status satisfies ToolCallItem["status"]}
        toolUseId={context.toolUseId}
        extra={<TaskSchemaWarning result={result} />}
      />
    );
  },
});
