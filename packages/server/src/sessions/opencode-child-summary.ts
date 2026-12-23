import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import type { OpenCodeDbChildSessionRow } from "./opencode-db-reader.js";

/** The fields a child summary takes from OpenCode's session JSON file. */
interface OpenCodeChildFile {
  id: string;
  title?: string;
  time?: { created?: number; updated?: number };
}

export function childSummaryFromDbRow(
  parentSessionId: string,
  row: OpenCodeDbChildSessionRow,
): ProviderChildSessionSummary {
  const title = row.title?.trim() || undefined;
  const agentType =
    row.agent?.trim() || agentTypeFromOpenCodeChildTitle(title) || undefined;
  return {
    id: row.id,
    parentSessionId,
    ...(title ? { title } : {}),
    ...(agentType ? { agentType } : {}),
    updatedAt: new Date(row.timeUpdated ?? 0).toISOString(),
  };
}

export function childSummaryFromFileSession(
  parentSessionId: string,
  sessionId: string,
  session: OpenCodeChildFile,
): ProviderChildSessionSummary {
  const title = session.title?.trim() || undefined;
  const agentType = agentTypeFromOpenCodeChildTitle(title);
  return {
    id: session.id || sessionId,
    parentSessionId,
    ...(title ? { title } : {}),
    ...(agentType ? { agentType } : {}),
    updatedAt: new Date(
      session.time?.updated ?? session.time?.created ?? 0,
    ).toISOString(),
  };
}

function agentTypeFromOpenCodeChildTitle(
  title: string | undefined,
): string | undefined {
  const match = title?.match(/\(@([^\s)]+)\s+subagent\)\s*$/i);
  return match?.[1];
}
