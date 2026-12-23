import { canonicalizeToolName } from "@yep-anywhere/shared/transcript/toolNames";
import type { ContentBlock, Message } from "../types";

const LAUNCH_TOOLS = new Set(["Task", "spawn_agent"]);
/** A result's own word for its child, in any provider's spelling. */
const NAMED_CHILD = /"agent_?id"\s*:\s*"[^"]|\bagentId: \S/i;

interface LaunchFacts {
  launches: string[];
  /** Answered calls; `true` when the call needs no further lookup. */
  answers: Array<[callId: string, done: boolean]>;
}

const NOTHING: LaunchFacts = { launches: [], answers: [] };
/** Messages are immutable, so each is read once however often the list grows. */
const read = new WeakMap<Message, LaunchFacts>();

function namesChild(message: Message, block: ContentBlock): boolean {
  const structured = message.toolUseResult as { agentId?: unknown } | undefined;
  return (
    typeof structured?.agentId === "string" ||
    NAMED_CHILD.test(
      typeof block.content === "string"
        ? block.content
        : JSON.stringify(block.content ?? ""),
    )
  );
}

function readFacts(message: Message): LaunchFacts {
  const content = message.message?.content ?? message.content;
  if (!Array.isArray(content)) return NOTHING;
  const facts: LaunchFacts = { launches: [], answers: [] };
  for (const block of content as ContentBlock[]) {
    if (
      block.type === "tool_use" &&
      block.id &&
      LAUNCH_TOOLS.has(canonicalizeToolName(block.name ?? ""))
    )
      facts.launches.push(block.id);
    else if (block.type === "tool_result" && block.tool_use_id)
      facts.answers.push([
        block.tool_use_id,
        Boolean(block.is_error) || namesChild(message, block),
      ]);
  }
  return facts.launches.length || facts.answers.length ? facts : NOTHING;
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
  const launches = new Set<string>();
  const answers = new Map<string, boolean>();
  for (const message of messages) {
    let facts = read.get(message);
    if (!facts) {
      facts = readFacts(message);
      read.set(message, facts);
    }
    for (const id of facts.launches) launches.add(id);
    for (const [id, done] of facts.answers) answers.set(id, done);
  }
  return [...launches]
    .filter((id) => answers.get(id) !== true && !isMatched(id))
    .map((toolUseId) => ({ toolUseId, answered: answers.has(toolUseId) }));
}
