import { structuredToolResult } from "@yep-anywhere/shared/transcript/agentResults";
import { canonicalizeToolName } from "@yep-anywhere/shared/transcript/toolNames";
import { answeredLaunch } from "../components/renderers/tools/subagentLaunchCall";
import type { ContentBlock, Message } from "../types";

type LaunchTool = Parameters<typeof answeredLaunch>[0];

interface CallFacts {
  launches: Array<[callId: string, tool: LaunchTool]>;
  answers: Array<[callId: string, block: ContentBlock]>;
}

const NOTHING: CallFacts = { launches: [], answers: [] };
/** Messages are immutable, so each is read once however often the list grows. */
const read = new WeakMap<Message, CallFacts>();
const settled = new WeakMap<ContentBlock, boolean>();

function readFacts(message: Message): CallFacts {
  const content = message.message?.content ?? message.content;
  if (!Array.isArray(content)) return NOTHING;
  const facts: CallFacts = { launches: [], answers: [] };
  for (const block of content as ContentBlock[]) {
    if (block.type === "tool_use" && block.id) {
      const tool = canonicalizeToolName(block.name ?? "");
      if (tool === "Task" || tool === "spawn_agent")
        facts.launches.push([block.id, tool]);
    } else if (block.type === "tool_result" && block.tool_use_id)
      facts.answers.push([block.tool_use_id, block]);
  }
  return facts.launches.length || facts.answers.length ? facts : NOTHING;
}

/** The answer, read as its row reads it, names the child or refuses it. */
function settles(
  tool: LaunchTool,
  message: Message,
  block: ContentBlock,
): boolean {
  let known = settled.get(block);
  if (known === undefined) {
    const launch = answeredLaunch(
      tool,
      structuredToolResult(tool, message, block) ??
        (typeof block.content === "string" ? block.content : ""),
      Boolean(block.is_error),
    );
    known = Boolean(launch?.childId || launch?.refused);
    settled.set(block, known);
  }
  return known;
}

export interface UnmatchedLaunch {
  toolUseId: string;
  answered: boolean;
}

/**
 * Subagent launches whose child is still unknown: neither the call's result,
 * a child summary nor an earlier lookup names it, and it was not refused.
 */
export function findUnmatchedLaunches(
  messages: readonly Message[],
  isMatched: (toolUseId: string) => boolean,
): UnmatchedLaunch[] {
  const launches = new Map<string, LaunchTool>();
  const answers = new Map<string, [Message, ContentBlock]>();
  for (const message of messages) {
    let facts = read.get(message);
    if (!facts) {
      facts = readFacts(message);
      read.set(message, facts);
    }
    for (const [id, tool] of facts.launches) launches.set(id, tool);
    for (const [id, block] of facts.answers) answers.set(id, [message, block]);
  }
  const unmatched: UnmatchedLaunch[] = [];
  for (const [toolUseId, tool] of launches) {
    if (isMatched(toolUseId)) continue;
    const answer = answers.get(toolUseId);
    if (!answer || !settles(tool, ...answer))
      unmatched.push({ toolUseId, answered: answer !== undefined });
  }
  return unmatched;
}
