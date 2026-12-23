export interface ClaudeAgentHeader {
  hasContent: boolean;
  /** The session the child's records say they belong to. */
  sessionId?: string;
  /** The call that launched it, which only older SDKs record here. */
  parentToolUseId?: string;
}

const HEADER_LINES = 5;

/**
 * What the first few records of a child transcript say about its launch. Reads
 * no further, so a long child costs no more than a short one. Leading blank
 * lines do not count; malformed lines do.
 */
export async function readClaudeAgentHeader(
  lines: AsyncIterable<string> | Iterable<string>,
): Promise<ClaudeAgentHeader> {
  const header: ClaudeAgentHeader = { hasContent: false };
  let read = 0;
  for await (const line of lines) {
    if (!header.hasContent && !line.trim()) continue;
    header.hasContent = true;
    read++;
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      if (typeof record.sessionId === "string")
        header.sessionId ??= record.sessionId;
      if (
        typeof record.parent_tool_use_id === "string" &&
        record.parent_tool_use_id
      )
        header.parentToolUseId ??= record.parent_tool_use_id;
    } catch {
      // Skip malformed lines
    }
    if (
      read >= HEADER_LINES ||
      (header.sessionId !== undefined && header.parentToolUseId !== undefined)
    )
      break;
  }
  return header;
}
