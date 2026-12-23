import type {
  OpenCodeStoredPart,
  ProviderChildSessionSummary,
} from "@yep-anywhere/shared";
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

/** The child a `task` tool part launched. */
export function childSessionIdFromStoredTaskPart(
  part: OpenCodeStoredPart,
): string | undefined {
  const metadata = asRecord(asRecord(part.state)?.metadata);
  const fromMeta =
    stringFromUnknown(metadata?.sessionId) ??
    stringFromUnknown(metadata?.session_id);
  if (fromMeta) return fromMeta;
  const output = asRecord(part.state)?.output;
  if (typeof output !== "string") return undefined;
  return output.match(/session_id:\s*(ses_[A-Za-z0-9]+)/)?.[1];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringFromUnknown(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
