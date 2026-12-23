import type { GetSessionInput, GetSessionResult } from "../sourceRuntime";
import { isActiveWindowRealUserTurn } from "./activeWindowTrimPolicy";
import type { SessionDetailCoordinator } from "./sessionDetailCoordinator";
import { getSessionDetailRetentionDefaults } from "./sessionDetailRetention";

const OLDER_USER_TURN_LOAD_PAGE_LIMIT = 8;

export interface OlderHistoryLoadOptions {
  coordinator: SessionDetailCoordinator;
  buildTailRequest(): GetSessionInput;
  /** Called for every reply, before it is applied. */
  onReply(data: GetSessionResult): void;
  /** Called after a reply changed the loaded window. */
  onApplied(boundary: string, data: GetSessionResult): void;
  /** The load stopped at its safety limit before exposing a user turn. */
  onContinuationRequired(): void;
}

/**
 * One reader demand advances through compact-boundary pages until it exposes
 * a real user turn. Bound both pages and newly retained bytes so a pathologically
 * large tool/assistant span requires an explicit continuation instead of
 * monopolizing the client.
 */
export async function loadOlderHistory({
  coordinator,
  buildTailRequest,
  onReply,
  onApplied,
  onContinuationRequired,
}: OlderHistoryLoadOptions): Promise<void> {
  const initialBytes = coordinator.getEntryApproxBytes() ?? 0;
  const additionalByteLimit = Math.max(
    1,
    getSessionDetailRetentionDefaults().maxBytes,
  );
  const seenCursors = new Set<string>();
  let pageCount = 0;
  let staleCursorRecoveryAttempted = false;
  while (pageCount < OLDER_USER_TURN_LOAD_PAGE_LIMIT) {
    const request = coordinator.buildOlderPageRequest();
    if (!request.requested) {
      break;
    }
    const cursor = request.input.beforeMessageId;
    if (!cursor || seenCursors.has(cursor)) {
      break;
    }
    seenCursors.add(cursor);

    const page = await coordinator.loadForWindow(request.input);
    const { data } = page;
    onReply(data);
    if (!page.isCurrent()) {
      if (coordinator.isClosed) break;
      // The window it extends was replaced; ask again from the new one.
      seenCursors.delete(cursor);
      continue;
    }

    // A server/client identity change can leave a mounted transcript with
    // a before-message cursor the freshly normalized transcript no longer
    // contains. The API reports that miss as an empty terminal page.
    // Refresh the bounded tail once to acquire its current cursor, then
    // continue the same explicit older-history demand.
    if (data.messages.length === 0) {
      if (staleCursorRecoveryAttempted) {
        break;
      }
      staleCursorRecoveryAttempted = true;
      const tail = await coordinator.loadForWindow(buildTailRequest());
      const refreshedTail = tail.data;
      onReply(refreshedTail);
      if (!tail.isCurrent()) {
        if (coordinator.isClosed) break;
        continue;
      }
      if (refreshedTail.messages.length === 0) {
        break;
      }
      coordinator.applyFullTailReconciliation(refreshedTail);
      onApplied("older-page-cursor-recovery", refreshedTail);
      continue;
    }

    pageCount += 1;
    coordinator.applyOlderPage(data);
    onApplied("older-page", data);

    if (data.messages.some(isActiveWindowRealUserTurn)) {
      break;
    }
    const nextRequest = coordinator.buildOlderPageRequest();
    if (!nextRequest.requested) {
      break;
    }
    const retainedAdditionalBytes = Math.max(
      0,
      (coordinator.getEntryApproxBytes() ?? initialBytes) - initialBytes,
    );
    const reachedSafetyBoundary =
      pageCount >= OLDER_USER_TURN_LOAD_PAGE_LIMIT ||
      retainedAdditionalBytes >= additionalByteLimit;
    if (reachedSafetyBoundary) {
      onContinuationRequired();
      break;
    }
  }
}
