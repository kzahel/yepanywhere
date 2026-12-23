import { wasStoppedWhileRunning } from "@yep-anywhere/shared/transcript/agentResults";
import type { z } from "zod";
import { classifyToolError } from "../../../lib/classifyToolError";
import { type LaunchOutcome, agentPathName } from "../../../lib/subagentLaunch";
import type { ContentBlock } from "../types";
import { prepareDisplay } from "./prepareDisplay";
import { toolDisplayContracts } from "./toolDisplayContracts";
import type { TaskInput, TaskResult } from "./types";

type SpawnAgentInput = z.output<typeof toolDisplayContracts.spawn_agent.input>;
type SpawnAgentResult = z.output<
  typeof toolDisplayContracts.spawn_agent.result
>;

/** What a launch call and its result say, in any provider's spelling. */
export interface SubagentLaunch {
  /** The parent's description of the work, or the name it gave the child. */
  name?: string;
  /** Codex: the name or path that identifies the child to its parent. */
  taskName?: string;
  nickname?: string;
  prompt?: string;
  agentType?: string;
  model?: string;
  childId?: string;
  outcome?: LaunchOutcome;
  durationMs?: number;
  tokens?: number;
  /** Why the provider refused or failed the call. */
  reason?: string;
  /** The call ended before it could start a child. */
  refused?: boolean;
  /** The child's final answer, when the call returned it. */
  answer?: readonly ContentBlock[];
}

const MAX_PROMPT_TITLE = 140;

function promptTitle(prompt: string | undefined): string | undefined {
  const text = prompt?.replace(/\s+/g, " ").trim();
  return text && text.length > MAX_PROMPT_TITLE
    ? `${text.slice(0, MAX_PROMPT_TITLE - 1)}…`
    : text;
}

/** The name a launch gives its child before any summary names it. */
export function launchName(launch: SubagentLaunch): string | undefined {
  return (
    launch.name ||
    agentPathName(launch.taskName) ||
    launch.nickname ||
    launch.agentType ||
    promptTitle(launch.prompt)
  );
}

function declinesLaunch(reason = ""): boolean {
  const { classification, label } = classifyToolError(reason);
  return (
    (classification === "user_rejection" && label !== "Interrupted") ||
    // The classifier also guesses a declined call from any short sentence.
    /^The user doesn't want to/.test(reason)
  );
}

/**
 * Whether an error came before the launch. An interruption or a provider
 * failure can end a child that ran, and its own record then still names it.
 */
function refusesLaunch(reason = ""): boolean {
  return (
    declinesLaunch(reason) ||
    classifyToolError(reason).classification === "validation_error"
  );
}

/**
 * A launch whose child's own record names the call, so it did start. Claude
 * stops a running call with the words of a declined one.
 */
export function startedLaunch(launch: SubagentLaunch): SubagentLaunch {
  if (!launch.refused) return launch;
  return declinesLaunch(launch.reason)
    ? { ...launch, refused: false, outcome: "interrupted", reason: undefined }
    : { ...launch, refused: false };
}

/** Claude's Task/Agent, and OpenCode's task. */
export function taskLaunch(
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
    // Its words tell the agent to stop; they give the reader no reason.
    if (reason && wasStoppedWhileRunning(reason))
      return { ...launch, outcome: "interrupted" };
    return {
      ...launch,
      outcome: "failed",
      reason,
      refused: !launch.childId && refusesLaunch(reason),
    };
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

/** Antigravity's own acknowledgement, before the server names the child. */
const ACKNOWLEDGEMENT = "Created the following subagent";

/** Codex, Antigravity's invoke_subagent and Grok's spawn_subagent. */
export function spawnLaunch(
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
    model: input?.model ?? report?.model,
    childId: report?.agentId,
  };
  // Codex refuses a launch in plain words, without marking the call failed.
  if (isError || (text && !text.startsWith(ACKNOWLEDGEMENT)))
    return {
      ...launch,
      outcome: "failed",
      reason: text || report?.text,
      refused: !launch.childId,
    };
  return report?.text
    ? { ...launch, answer: [{ type: "text", text: report.text }] }
    : launch;
}

/** The same reading, for code that looks at a call without showing it. */
export function answeredLaunch(
  tool: "Task" | "spawn_agent",
  result: unknown,
  isError: boolean,
): SubagentLaunch | undefined {
  const record = {
    input: {},
    result,
    isError,
    status: isError ? ("error" as const) : ("complete" as const),
  };
  if (tool === "Task") {
    const { result: read } = prepareDisplay(toolDisplayContracts.Task, record);
    return read?.success
      ? taskLaunch(undefined, read.data, isError)
      : undefined;
  }
  const { result: read } = prepareDisplay(
    toolDisplayContracts.spawn_agent,
    record,
  );
  return read?.success ? spawnLaunch(undefined, read.data, isError) : undefined;
}
