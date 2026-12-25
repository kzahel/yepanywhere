/**
 * How a share viewer's transcript grows: later rows and corrections from a
 * live poll, a fresh window after missed history, and older pages on request.
 */
import type {
  PublicSessionShareResponse,
  PublicShareHistory,
} from "@yep-anywhere/shared";
import { shareHistory } from "./publicShareDelegation";

type ShareMessage = PublicSessionShareResponse["session"]["messages"][number];

export interface PublicShareTranscript {
  response: PublicSessionShareResponse;
  /** Null when the oldest row held is the transcript's first. */
  olderCursor: string | null;
  totalMessageCount?: number;
}

function messageId(message: ShareMessage): string | null {
  const { id, uuid } = message as { id?: unknown; uuid?: unknown };
  if (typeof id === "string" && id) return id;
  return typeof uuid === "string" && uuid ? uuid : null;
}

/** The cursor for the rows after this transcript; none for a frozen one. */
export function newestShareMessageId(
  transcript: PublicShareTranscript | null,
): string | undefined {
  if (transcript?.response.share.mode !== "live") return undefined;
  const { messages } = transcript.response.session;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const id = message && messageId(message);
    if (id) return id;
  }
  return undefined;
}

/**
 * Appends rows not yet held and puts a changed copy of a held row in its
 * place. Returns the same array when nothing differs, so an idle poll does
 * not render the transcript again.
 */
function mergeRows(
  held: ShareMessage[],
  incoming: readonly ShareMessage[],
): ShareMessage[] {
  if (incoming.length === 0) return held;
  const positions = new Map<string, number>();
  held.forEach((message, index) => {
    const id = messageId(message);
    if (id && !positions.has(id)) positions.set(id, index);
  });
  let merged: ShareMessage[] | null = null;
  for (const message of incoming) {
    const id = messageId(message);
    const position = id ? positions.get(id) : undefined;
    if (position === undefined) {
      merged ??= [...held];
      if (id) positions.set(id, merged.length);
      merged.push(message);
      continue;
    }
    const current = (merged ?? held)[position];
    if (JSON.stringify(current) === JSON.stringify(message)) continue;
    merged ??= [...held];
    merged[position] = message;
  }
  return merged ?? held;
}

function withHistory(
  response: PublicSessionShareResponse,
  history: PublicShareHistory | undefined,
): PublicShareTranscript {
  return {
    response,
    olderCursor: history?.olderCursor ?? null,
    totalMessageCount: history?.total,
  };
}

/** `incremental` says the reply answers a request for rows after a cursor. */
export function applyShareResponse(
  current: PublicShareTranscript | null,
  next: PublicSessionShareResponse,
  incremental: boolean,
): PublicShareTranscript {
  const history = shareHistory(next);
  if (
    !current ||
    !incremental ||
    history?.replace ||
    current.response.share.mode !== "live" ||
    next.share.mode !== "live"
  ) {
    return withHistory(next, history);
  }
  const held = current.response.session;
  const messages = mergeRows(held.messages, next.session.messages);
  return {
    response: {
      share: next.share,
      session: {
        ...next.session,
        messageCount: Math.max(
          held.messageCount,
          next.session.messageCount,
          messages.length,
        ),
        messages,
      },
    },
    // The reply describes the rows after the cursor, not the window's start.
    olderCursor: current.olderCursor,
    totalMessageCount: history?.total ?? current.totalMessageCount,
  };
}

/**
 * Puts the page read at `cursor` before the rows held. A page for a window
 * that has since been replaced belongs nowhere, and changes nothing.
 */
export function prependSharePage(
  current: PublicShareTranscript,
  cursor: string,
  page: PublicSessionShareResponse,
): PublicShareTranscript {
  if (current.olderCursor !== cursor) return current;
  const history = shareHistory(page);
  const { session } = current.response;
  const heldIds = new Set(session.messages.map(messageId));
  const older = page.session.messages.filter((message) => {
    const id = messageId(message);
    return !id || !heldIds.has(id);
  });
  return {
    response: {
      ...current.response,
      session: { ...session, messages: [...older, ...session.messages] },
    },
    // The same cursor again would ask for the same page forever.
    olderCursor:
      history?.olderCursor && history.olderCursor !== cursor
        ? history.olderCursor
        : null,
    totalMessageCount: history?.total ?? current.totalMessageCount,
  };
}
