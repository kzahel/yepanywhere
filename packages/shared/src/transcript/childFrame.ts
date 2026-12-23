/**
 * Whether a provider message belongs to a subagent's transcript, not to the
 * session that carries it: marked by the server, naming its launch call
 * (`parent_tool_use_id`, older Claude SDKs), or a sidechain record of a named
 * agent. Live process history can hold any of the three.
 */
export function isChildFrame(message: object): boolean {
  const { isSubagent, parent_tool_use_id, agentId, isSidechain } =
    message as Record<string, unknown>;
  return Boolean(
    isSubagent === true || parent_tool_use_id || (agentId && isSidechain),
  );
}

/** The messages without child frames; the same array when it has none. */
export function withoutChildFrames<T extends object>(messages: T[]): T[] {
  return messages.some(isChildFrame)
    ? messages.filter((message) => !isChildFrame(message))
    : messages;
}
