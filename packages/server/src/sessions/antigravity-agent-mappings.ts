import type { Message } from "../supervisor/types.js";
import {
  type AntigravitySubagentCall,
  type AntigravitySubagentLaunch,
  parseSpawnAgentResultId,
} from "./antigravity-subagent-links.js";
import type { AntigravitySummaryRow } from "./antigravity-summaries.js";
import type { AgentMapping } from "./reader.js";

type ChildRows = ReadonlyMap<string, AntigravitySummaryRow>;

/** The `spawn_agent` calls of a page, and what their results say. */
export interface AntigravitySpawnCalls {
  calls: AntigravitySubagentCall[];
  /** The direct child each successful result names. */
  embeddedByCall: Map<string, string>;
  failedCalls: Set<string>;
}

function spawnCall(id: string, rawInput: unknown): AntigravitySubagentCall {
  const input =
    rawInput && typeof rawInput === "object"
      ? (rawInput as Record<string, unknown>)
      : {};
  return {
    toolUseId: id,
    ...(typeof input.description === "string"
      ? { role: input.description }
      : {}),
    ...(typeof input.subagent_type === "string"
      ? { typeName: input.subagent_type }
      : typeof input.role === "string"
        ? { typeName: input.role }
        : {}),
    ...(typeof input.prompt === "string" ? { prompt: input.prompt } : {}),
  };
}

export function collectAntigravitySpawnCalls(
  entries: readonly Message[],
  directChildren: ChildRows,
): AntigravitySpawnCalls {
  const calls: AntigravitySubagentCall[] = [];
  const embeddedByCall = new Map<string, string>();
  const failedCalls = new Set<string>();
  const addResult = (callId: string, isError: boolean, content: unknown) => {
    if (isError) {
      failedCalls.add(callId);
      embeddedByCall.delete(callId);
    } else if (!failedCalls.has(callId)) {
      const childId = parseSpawnAgentResultId(content);
      if (childId && directChildren.has(childId)) {
        embeddedByCall.set(callId, childId);
      }
    }
  };
  for (const entry of entries) {
    const blocks = Array.isArray(entry.message?.content)
      ? entry.message.content
      : [];
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      if (
        block.type === "tool_use" &&
        block.name === "spawn_agent" &&
        typeof block.id === "string"
      ) {
        calls.push(spawnCall(block.id, block.input));
      } else if (
        block.type === "tool_result" &&
        typeof block.tool_use_id === "string"
      ) {
        addResult(block.tool_use_id, block.is_error === true, block.content);
      }
    }
  }
  return { calls, embeddedByCall, failedCalls };
}

function agentMapping(
  toolUseId: string,
  agentId: string,
  origin: { role?: string; typeName?: string },
  row: AntigravitySummaryRow | undefined,
): AgentMapping {
  return {
    toolUseId,
    agentId,
    ...(row?.agentName
      ? { agentType: row.agentName }
      : origin.typeName
        ? { agentType: origin.typeName }
        : {}),
    ...(origin.role
      ? { description: origin.role }
      : row?.title
        ? { description: row.title }
        : {}),
    ...(row?.nestingDepth !== undefined && row.nestingDepth > 0
      ? { spawnDepth: row.nestingDepth }
      : {}),
  };
}

/** Map the calls whose result names a child; the rest need launch records. */
export function mapEmbeddedAntigravityCalls(
  { calls, embeddedByCall, failedCalls }: AntigravitySpawnCalls,
  directChildren: ChildRows,
): {
  mappings: AgentMapping[];
  unresolved: AntigravitySubagentCall[];
  /** Direct children no result names. */
  remainingIds: Set<string>;
} {
  const mappings: AgentMapping[] = [];
  const unresolved: AntigravitySubagentCall[] = [];
  const remainingIds = new Set(directChildren.keys());
  for (const call of calls) {
    if (failedCalls.has(call.toolUseId)) continue;
    const embedded = embeddedByCall.get(call.toolUseId);
    if (embedded) {
      remainingIds.delete(embedded);
      mappings.push(
        agentMapping(
          call.toolUseId,
          embedded,
          call,
          directChildren.get(embedded),
        ),
      );
    } else {
      unresolved.push(call);
    }
  }
  return { mappings, unresolved, remainingIds };
}

export function mapAntigravityLaunches(
  correlated: Iterable<[string, AntigravitySubagentLaunch]>,
  directChildren: ChildRows,
): AgentMapping[] {
  return [...correlated].map(([toolUseId, launch]) =>
    agentMapping(
      toolUseId,
      launch.childId,
      launch,
      directChildren.get(launch.childId),
    ),
  );
}
