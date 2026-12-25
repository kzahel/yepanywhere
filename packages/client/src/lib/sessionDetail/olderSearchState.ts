import type { UserTurnNavAnchor } from "../../components/userTurnRailLayout";
import type { SessionHistorySearchPageResult } from "../sessionHistorySearch";
import type { GetSessionResult } from "../sourceRuntimeTypes";

const HISTORY_SEARCH_RESULT_LIMIT = 512;

export interface OlderSearchMatch extends UserTurnNavAnchor {
  pageCursor: string;
}

/** How far a search has read back through the unloaded transcript. */
export interface OlderSearchState {
  cursor: string | null;
  error: boolean;
  hasOlder: boolean;
  key: string;
  limitReached: boolean;
  loading: boolean;
  matches: OlderSearchMatch[];
  pagesScanned: number;
  checkedMessageCount: number;
  totalMessageCount: number;
}

export function createOlderSearchState(
  key: string,
  cursor: string | null,
  hasOlder: boolean,
): OlderSearchState {
  return {
    cursor,
    error: false,
    hasOlder: hasOlder && cursor !== null,
    key,
    limitReached: false,
    loading: false,
    matches: [],
    pagesScanned: 0,
    checkedMessageCount: 0,
    totalMessageCount: 0,
  };
}

/** Display objects placed after one of the page's own messages. */
export function displayObjectsOnPage(page: GetSessionResult) {
  const pageMessageIds = new Set(
    page.messages.flatMap((message) =>
      [message.uuid, message.id].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  );
  return (
    page.session.transcriptDisplayObjects?.filter((object) =>
      object.placementAfterMessageId === ""
        ? page.pagination?.hasOlderMessages === false
        : pageMessageIds.has(object.placementAfterMessageId),
    ) ?? []
  );
}

/** Fold the page read at `cursor` in; `newMatches` were not known before it. */
export function addOlderSearchPage(
  state: OlderSearchState,
  cursor: string,
  page: GetSessionResult,
  result: SessionHistorySearchPageResult,
): { state: OlderSearchState; newMatches: OlderSearchMatch[] } {
  const nextCursor = page.pagination?.hasOlderMessages
    ? (page.pagination.truncatedBeforeMessageId ?? null)
    : null;
  const pageMatches: OlderSearchMatch[] = result.matches.map((match) => ({
    ...match,
    pageCursor: cursor,
  }));
  const retainedIds = new Set(state.matches.map((match) => match.id));
  const newMatches = pageMatches.filter((match) => !retainedIds.has(match.id));
  const byId = new Map<string, OlderSearchMatch>();
  for (const match of [...pageMatches, ...state.matches]) {
    if (!byId.has(match.id)) byId.set(match.id, match);
  }
  const combined = [...byId.values()];
  return {
    newMatches,
    state: {
      ...state,
      cursor: nextCursor,
      error: false,
      hasOlder: nextCursor !== null,
      limitReached:
        result.matchesTruncated ||
        combined.length >= HISTORY_SEARCH_RESULT_LIMIT,
      matches:
        combined.length > HISTORY_SEARCH_RESULT_LIMIT
          ? combined.slice(-HISTORY_SEARCH_RESULT_LIMIT)
          : combined,
      pagesScanned: state.pagesScanned + 1,
      checkedMessageCount: state.checkedMessageCount + page.messages.length,
      totalMessageCount:
        page.pagination?.totalMessageCount ?? state.totalMessageCount,
    },
  };
}
