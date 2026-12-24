import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, type stat } from "node:fs/promises";
import type { CodexSessionEntry } from "@yep-anywhere/shared";
import { isCompressedCodexRolloutPath } from "../utils/codexRolloutFiles.js";
import {
  codexOutputMayMatch,
  parseCodexSpawnAgentOutput,
  parseCodexStartedChild,
} from "./codex-child-launch-metadata.js";

export interface CodexAgentMapping {
  toolUseId: string;
  agentId: string;
}

export interface CodexAgentMappingCache {
  filePath: string;
  fileIdentity: string;
  ctimeMs: number;
  /** A stable file version was verified after extracting these historical ids. */
  verified: boolean;
  /** Partial windows may add known anchors but cannot certify their absence. */
  complete: boolean;
  digest: string;
  mtimeMs: number;
  size: number;
  mappings: CodexAgentMapping[];
}

export function validateContiguousCodexOrdinals(
  entries: readonly CodexSessionEntry[],
  filePath: string,
  expectedOrdinal?: number,
): number | undefined {
  let nextOrdinal = expectedOrdinal;
  for (const entry of entries) {
    const ordinal = (entry as { ordinal?: unknown }).ordinal;
    if (!Number.isSafeInteger(ordinal) || Number(ordinal) < 0) {
      throw new Error(`Codex rollout has an unsafe leaf ordinal: ${filePath}`);
    }
    const numericOrdinal = Number(ordinal);
    if (nextOrdinal !== undefined && numericOrdinal !== nextOrdinal) {
      throw new Error(
        `Codex rollout has a non-contiguous leaf ordinal: ${filePath}`,
      );
    }
    nextOrdinal = numericOrdinal + 1;
  }
  return nextOrdinal;
}

export function codexMappingAnchors(
  cache?: CodexAgentMappingCache,
): Map<string, string | null> {
  const result = new Map<string, string | null>();
  for (const m of cache?.mappings ?? []) {
    if (m.toolUseId.length > 1024) continue;
    const previous = result.get(m.agentId);
    result.set(
      m.agentId,
      previous === undefined || previous === m.toolUseId ? m.toolUseId : null,
    );
  }
  return result;
}

export class CodexAgentMappingCollector {
  private readonly spawnAgentCallIds = new Set<string>();
  private readonly seenToolUseIds = new Set<string>();
  private readonly mappings: CodexAgentMapping[] = [];

  acceptsLine(line: string): boolean {
    if (line.includes('"spawn_agent"')) return true;
    return (
      this.spawnAgentCallIds.size > 0 &&
      ((line.includes('"function_call_output"') &&
        codexOutputMayMatch(line, this.spawnAgentCallIds)) ||
        line.includes('"SubAgentActivity"') ||
        line.includes('"sub_agent_activity"'))
    );
  }

  add(entry: CodexSessionEntry): void {
    const started = parseCodexStartedChild(entry);
    if (
      started &&
      this.spawnAgentCallIds.has(started.toolUseId) &&
      !this.seenToolUseIds.has(started.toolUseId)
    ) {
      this.mappings.push({ toolUseId: started.toolUseId, agentId: started.id });
      this.seenToolUseIds.add(started.toolUseId);
    }
    if (entry.type !== "response_item") {
      return;
    }

    const payload = entry.payload;
    if (payload.type === "function_call" && payload.name === "spawn_agent") {
      this.spawnAgentCallIds.add(payload.call_id);
      return;
    }

    if (
      payload.type !== "function_call_output" ||
      !payload.call_id ||
      !this.spawnAgentCallIds.has(payload.call_id) ||
      this.seenToolUseIds.has(payload.call_id)
    ) {
      return;
    }

    const agentId = parseCodexSpawnAgentOutput(payload.output);
    if (!agentId) {
      return;
    }

    this.mappings.push({ toolUseId: payload.call_id, agentId });
    this.seenToolUseIds.add(payload.call_id);
  }

  result(): CodexAgentMapping[] {
    return this.mappings.map((mapping) => ({ ...mapping }));
  }
}

export function agentMappingDigest(
  mappings: readonly CodexAgentMapping[],
): string {
  return createHash("sha256")
    .update(
      mappings
        .map((m) => JSON.stringify([m.toolUseId, m.agentId]))
        .sort()
        .join("\n"),
    )
    .digest("hex");
}

export function collectCodexAgentMappings(
  entries: readonly CodexSessionEntry[],
): CodexAgentMapping[] {
  const collector = new CodexAgentMappingCollector();
  for (const entry of entries) {
    collector.add(entry);
  }
  return collector.result();
}

export async function verifyMappingCache(
  candidate: CodexAgentMappingCache,
): Promise<boolean> {
  const file = await open(
    candidate.filePath,
    constants.O_RDONLY |
      (process.platform === "win32"
        ? 0
        : constants.O_NOFOLLOW | constants.O_NONBLOCK),
  );
  try {
    const matches = (s: Awaited<ReturnType<typeof stat>>) =>
      s.isFile() &&
      candidate.fileIdentity === `${Number(s.dev)}\0${Number(s.ino)}` &&
      candidate.size === Number(s.size) &&
      candidate.mtimeMs === Number(s.mtimeMs) &&
      candidate.ctimeMs === Number(s.ctimeMs);
    if (!matches(await file.stat())) return false;
    // The display reader accepts a valid JSON EOF before its newline. New
    // plain-file durable anchors wait for record termination. A compressed
    // archive is instead fenced by its complete decompression/file version.
    if (!isCompressedCodexRolloutPath(candidate.filePath)) {
      if (!candidate.size) return false;
      const end = Buffer.alloc(1);
      const { bytesRead } = await file.read(end, 0, 1, candidate.size - 1);
      if (bytesRead !== 1 || end[0] !== 0x0a) return false;
    }
    return matches(await file.stat());
  } finally {
    await file.close();
  }
}
