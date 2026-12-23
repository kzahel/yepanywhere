import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { Message } from "../supervisor/types.js";
import type { SessionIdentity } from "./SessionIdentityStore.js";

type HistoryRow = Pick<Message, "type" | "message"> & Record<string, unknown>;

const words = (text: string) => text.replace(/\s+/g, " ").trim();

function userText(row: HistoryRow): string | undefined {
  if (row.type !== "user" || row.isMeta || row.isSidechain) return;
  if (row.parent_tool_use_id) return;
  const content = row.message?.content;
  if (typeof content === "string") return words(content);
  if (!Array.isArray(content)) return;
  return words(
    content
      .map((block) =>
        typeof block === "object" && block && block.type === "text"
          ? String(block.text ?? "")
          : "",
      )
      .join("\n"),
  );
}

/** True only while a lost owner left the first input's outcome unknown. */
export function creationAwaitsHistory(
  metadata: SessionMetadataService | undefined,
  identity: SessionIdentity | undefined,
): boolean {
  if (!metadata || !identity?.native) return false;
  const status = metadata.creations?.statusForSession(identity.sessionId);
  return (
    status?.state === "uncertain" &&
    status.delivery !== "consumed" &&
    status.kind !== "copy" &&
    status.initialInputExpected !== false
  );
}

/**
 * Settles an uncertain startup from the session's own bound native history.
 * The provider having stored the saved prompt as a user turn proves delivery;
 * its absence proves nothing and changes nothing. A live owner's attempt is
 * never touched, and nothing is ever sent. See topics/session-identity.md.
 */
export function confirmCreationFromHistory(
  metadata: SessionMetadataService | undefined,
  identity: SessionIdentity | undefined,
  rows: readonly HistoryRow[],
): boolean {
  if (!metadata || !identity?.native) return false;
  if (!creationAwaitsHistory(metadata, identity)) return false;
  const saved = metadata.creations.getForSession(identity.sessionId);
  const prompt = words(saved?.request?.message ?? "");
  if (!saved?.initialInputId || !prompt) return false;
  // Providers may append file references after the prompt's own text.
  const delivered = rows.some((row) => {
    const text = userText(row);
    return text === prompt || text?.startsWith(`${prompt} `);
  });
  if (!delivered) return false;
  metadata.creations.confirmOwnedInput(
    saved.attempt,
    identity.native,
    saved.initialInputId,
  );
  return true;
}
