import type { DraftSlot } from "@yep-anywhere/shared";
import {
  draftAccountOwners as owners,
  draftAsyncQuestionSource,
} from "./draftAccountStorage";

export interface Address {
  source: string;
  slot: DraftSlot;
  format: "envelope" | "string" | "questions" | "async" | "comments";
}

/**
 * The slot a logical draft key names. Keys without a source segment belong to
 * `currentSource`, which the sync facade owns.
 */
export function parseDraftAddress(
  key: string,
  currentSource: string,
): Address | null {
  try {
    const parts = key.split(":").map(decodeURIComponent);
    if (key.startsWith("draft-message-"))
      return {
        source: "local",
        slot: { kind: "session", sessionId: key.slice(14) },
        format: "envelope",
      };
    const source = parts[1] ?? currentSource;
    if (parts[0] === "draft-message")
      return {
        source,
        slot: { kind: "session", sessionId: parts.slice(2).join(":") },
        format: "envelope",
      };
    if (parts[0] === "draft-new-session")
      return {
        source,
        slot: {
          kind: "new-session",
          ...(parts[2] ? { projectId: parts[2] } : {}),
        },
        format: "envelope",
      };
    if (parts[0] === "fab-draft")
      return { source, slot: { kind: "floating" }, format: "envelope" };
    if (parts[0] === "draft-handoff")
      return {
        source: currentSource,
        slot: { kind: "handoff", sessionId: parts[1] },
        format: "envelope",
      };
    if (parts[0] === "draft-tool-approval-feedback")
      return {
        source,
        slot: { kind: "approval", sessionId: parts[2] },
        format: "string",
      };
    if (parts[0] === "draft-question-other")
      return {
        source,
        slot: { kind: "question", sessionId: parts[2] },
        format: "questions",
      };
    if (parts[0] === "yep-async-questions") {
      const known = [...owners.keys(), currentSource, "local"];
      const source = draftAsyncQuestionSource(key, known);
      if (source) {
        const rest = key.slice(`yep-async-questions:${source}:`.length);
        const split = rest.indexOf(":");
        if (split > 0)
          return {
            source,
            slot: {
              kind: "async-question",
              sessionId: rest.slice(0, split),
              field: rest.slice(split + 1),
            },
            format: "async",
          };
      }
    }
    if (parts[0] === "session-file-comments")
      return {
        source,
        slot: {
          kind: "file-comments",
          sessionId: parts[2],
          projectId: parts[3],
          field: parts.slice(4).join(":"),
        },
        format: "comments",
      };
  } catch {
    /* Unknown legacy keys remain local. */
  }
  return null;
}
export function draftLocalKey(source: string, slot: DraftSlot): string {
  const e = encodeURIComponent;
  switch (slot.kind) {
    case "session":
      return source === "local"
        ? `draft-message-${slot.sessionId}`
        : `draft-message:${e(source)}:${e(slot.sessionId ?? "")}`;
    case "new-session":
      return `draft-new-session:${e(source)}${slot.projectId ? `:${e(slot.projectId)}` : ""}`;
    case "floating":
      return `fab-draft:${e(source)}`;
    case "handoff":
      return `draft-handoff:${slot.sessionId}`;
    case "approval":
      return `draft-tool-approval-feedback:${e(source)}:${e(slot.sessionId ?? "")}`;
    case "question":
      return `draft-question-other:${e(source)}:${e(slot.sessionId ?? "")}`;
    case "async-question":
      return `yep-async-questions:${source}:${slot.sessionId}:${slot.field}`;
    case "file-comments":
      return [
        "session-file-comments",
        source,
        slot.sessionId ?? "",
        slot.projectId ?? "",
        slot.field ?? "",
      ]
        .map(e)
        .join(":");
  }
}
