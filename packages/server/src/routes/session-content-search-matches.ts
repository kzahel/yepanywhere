import {
  getCollapsedSearchPreviewText,
  normalizeSearchPreviewText,
  type SessionContentSearchBatch,
} from "@yep-anywhere/shared";
import type { IssueTextBatch } from "../sessions/issue-text-reader.js";

/** The parts of a content search request that decide what matches. */
export interface ContentSearchFilter {
  query: string;
  roles: readonly ("user" | "assistant")[];
  after?: number;
  before?: number;
  includeSearchText?: boolean;
}

type SearchedMessage = IssueTextBatch["messages"][number];

function searchableText(text: string): string {
  return text.replace(/\s+/g, " ").toLowerCase();
}

/** An untimed message is outside any requested range. */
function withinRange(
  message: SearchedMessage,
  { after, before }: ContentSearchFilter,
): boolean {
  if (after === undefined && before === undefined) return true;
  const timestamp = Date.parse(message.timestamp ?? "");
  return (
    Number.isFinite(timestamp) &&
    timestamp >= (after ?? -Infinity) &&
    timestamp <= (before ?? Infinity)
  );
}

/**
 * The messages of one batch that match, numbered from `startOrdinal`, which
 * counts every message read before them. Returns the count for the next batch.
 */
export function matchContentSearchBatch(
  messages: readonly SearchedMessage[],
  filter: ContentSearchFilter,
  startOrdinal: number,
): { matches: SessionContentSearchBatch["matches"]; ordinal: number } {
  const needle = searchableText(filter.query);
  const matches: SessionContentSearchBatch["matches"] = [];
  let ordinal = startOrdinal;
  for (const message of messages) {
    ordinal++;
    if (
      !message.role ||
      !filter.roles.includes(message.role) ||
      !withinRange(message, filter) ||
      !searchableText(normalizeSearchPreviewText(message.text)).includes(needle)
    )
      continue;
    // The latest matching copy of a resent turn stands for it.
    const earlier = message.resent
      ? matches.findIndex((match) => match.id === message.id)
      : -1;
    if (earlier >= 0) matches.splice(earlier, 1);
    matches.push({
      id: message.id,
      role: message.role,
      ordinal,
      timestamp: message.timestamp,
      preview: getCollapsedSearchPreviewText(message.text, filter.query),
      ...(filter.includeSearchText ? { searchText: message.text } : {}),
    });
  }
  return { matches, ordinal };
}
