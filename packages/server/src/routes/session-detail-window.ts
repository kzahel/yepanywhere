import type {
  DurableLocalCommandMessage,
  DurableRecapMessage,
  DurableSyntheticDoneMessage,
} from "@yep-anywhere/shared";
import { getCodexMessageSourceByteCursor } from "../sessions/codex-message-identity.js";
import {
  type PaginationInfo,
  sliceAtCompactAndUserTurnBoundaries,
  sliceAtCompactBoundaries,
  sliceAtUserTurnBoundary,
  withLogPageCursor,
} from "../sessions/pagination.js";
import type { LoadedSession } from "../sessions/types.js";
import type { Session } from "../supervisor/types.js";

export const DEFAULT_SESSION_DETAIL_TAIL_COMPACTIONS = 2;

export type DurableSessionOverlayMessage =
  | DurableRecapMessage
  | DurableLocalCommandMessage
  | DurableSyntheticDoneMessage;

export interface SessionDetailWindowRequest {
  session: Session;
  loadedSession: LoadedSession;
  afterMessageId: string | undefined;
  beforeMessageId: string | undefined;
  effectiveTailCompactions: number | undefined;
  tailFrom: string | undefined;
  requestedTailTurns: number | undefined;
  overlayCursor: DurableSessionOverlayMessage | undefined;
  providerAfterMessageId: string | undefined;
  incrementalAnchorFound: boolean;
}

/** Cut a normalized provider read to the window a detail request asked for. */
export function selectSessionDetailWindow({
  session,
  loadedSession,
  afterMessageId,
  beforeMessageId,
  effectiveTailCompactions,
  tailFrom,
  requestedTailTurns,
  overlayCursor,
  providerAfterMessageId,
  incrementalAnchorFound,
}: SessionDetailWindowRequest): {
  session: Session;
  paginationInfo: PaginationInfo | undefined;
  overlayAnchor: DurableSessionOverlayMessage | undefined;
} {
  // Apply pagination BEFORE expensive augmentation. Compact boundaries set
  // the authorized history scope by default; turn selectors may narrow that
  // scope but cannot broaden it unless fullHistory=1 removed the default.
  // Skip initial-window slicing for incremental forward fetches. A provider-
  // bounded older page already ends before its requested cursor.
  // A durable overlay anchors a catch-up only when the window the provider
  // read reaches back to it.
  const windowStart = loadedSession.readWindow?.omittedPrefix
    ? Date.parse(String(session.messages[0]?.timestamp ?? ""))
    : Number.NEGATIVE_INFINITY;
  const overlayAnchor =
    overlayCursor && Date.parse(overlayCursor.timestamp) >= windowStart
      ? overlayCursor
      : undefined;
  const providerBoundedOlderPage =
    loadedSession.readWindow?.kind === "compact-page" ||
    ((loadedSession.readWindow?.kind === "indexed-selection" ||
      loadedSession.readWindow?.kind === "log-page") &&
      loadedSession.readWindow.before);
  let paginationInfo: PaginationInfo | undefined;
  if (
    !afterMessageId &&
    effectiveTailCompactions !== undefined &&
    !beforeMessageId &&
    (tailFrom || requestedTailTurns !== undefined)
  ) {
    const sliced = sliceAtCompactAndUserTurnBoundaries(
      session.messages,
      effectiveTailCompactions,
      requestedTailTurns ?? 20,
      tailFrom,
    );
    session = { ...session, messages: sliced.messages };
    paginationInfo = sliced.pagination;
  } else if (
    !afterMessageId &&
    effectiveTailCompactions === undefined &&
    (tailFrom || requestedTailTurns !== undefined)
  ) {
    const sliced = sliceAtUserTurnBoundary(
      session.messages,
      requestedTailTurns ?? 20,
      tailFrom,
    );
    session = { ...session, messages: sliced.messages };
    paginationInfo = sliced.pagination;
  } else if (effectiveTailCompactions !== undefined && !afterMessageId) {
    const sliced = sliceAtCompactBoundaries(
      session.messages,
      effectiveTailCompactions,
      providerBoundedOlderPage ? undefined : beforeMessageId,
    );
    session = { ...session, messages: sliced.messages };
    paginationInfo = sliced.pagination;
  }
  // A durable overlay older than the provider's window is a missed anchor:
  // the window is the answer, as a replacement, with the provider's own
  // older cursor set below before its boundary is checked.
  if (overlayCursor && !overlayAnchor) {
    const sliced = sliceAtCompactBoundaries(
      session.messages,
      effectiveTailCompactions ?? DEFAULT_SESSION_DETAIL_TAIL_COMPACTIONS,
    );
    session = { ...session, messages: sliced.messages };
    paginationInfo = sliced.pagination;
  }
  if (
    loadedSession.readWindow &&
    paginationInfo?.hasOlderMessages &&
    (session.provider === "codex" || session.provider === "codex-oss")
  ) {
    const firstMessage = session.messages[0];
    const sourceCursor = firstMessage
      ? getCodexMessageSourceByteCursor(firstMessage)
      : undefined;
    if (!sourceCursor) {
      throw new Error(
        "Provider compact-window read did not expose its source cursor",
      );
    }
    paginationInfo = {
      ...paginationInfo,
      truncatedBeforeMessageId: sourceCursor,
    };
  }
  // A provider window that omitted older history must surface that as an
  // older-page cursor, or the client would treat this page as the start of
  // history. The converse is legitimate: a turn selector may narrow a
  // complete provider read and report older messages it trimmed itself.
  if (
    loadedSession.readWindow?.omittedPrefix &&
    loadedSession.readWindow.kind !== "log-page" &&
    !overlayAnchor &&
    !incrementalAnchorFound &&
    (!paginationInfo?.hasOlderMessages ||
      paginationInfo.truncatedBeforeMessageId === undefined)
  ) {
    throw new Error(
      "Provider compact-window read did not preserve its older-history boundary",
    );
  }
  // Codex normalized IDs can drift between stream and JSONL. If an
  // incremental request misses its anchor, never return the full historical
  // session into a compact-tail client; bound the fallback to the same tail
  // window used for initial loads.
  if (providerAfterMessageId && !incrementalAnchorFound) {
    const sliced = sliceAtCompactBoundaries(
      session.messages,
      effectiveTailCompactions ?? DEFAULT_SESSION_DETAIL_TAIL_COMPACTIONS,
    );
    session = { ...session, messages: sliced.messages };
    paginationInfo = sliced.pagination;
  }
  if (
    loadedSession.readWindow?.kind === "log-page" &&
    !incrementalAnchorFound &&
    !overlayAnchor
  )
    paginationInfo = withLogPageCursor(
      session.messages,
      loadedSession.readWindow.omittedPrefix,
      paginationInfo,
      loadedSession.readWindow.cut === "turns" ? "user_turn" : undefined,
    );
  if (paginationInfo && loadedSession.projectionTotals) {
    const totals = loadedSession.projectionTotals;
    paginationInfo = {
      ...paginationInfo,
      totalMessageCount: totals.messages,
      totalCompactions: totals.compactions,
      ...(paginationInfo.totalUserTurns !== undefined
        ? { totalUserTurns: totals.userTurns }
        : {}),
    };
  }
  return { session, paginationInfo, overlayAnchor };
}
