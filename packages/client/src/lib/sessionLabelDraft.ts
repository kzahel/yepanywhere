import {
  MAX_SESSION_LABELS,
  normalizeSessionLabel,
} from "@yep-anywhere/shared";

/** Labels offered as one-tap additions in the label editor. */
export const COMMON_SESSION_LABELS = [
  "implementor",
  "reviewer",
  "supervisor",
] as const;

export type SessionLabelDraftResult =
  | { labels: string[] }
  | { error: "invalid"; token: string }
  | { error: "too-many" };

/** Split typed text into label tokens; commas and whitespace separate them. */
function labelTokens(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean);
}

/**
 * Add the labels typed in `text` to `current`, normalized as the server will
 * store them (trimmed, lowercased, deduplicated in first-seen order).
 */
export function addSessionLabels(
  current: readonly string[],
  text: string,
): SessionLabelDraftResult {
  const labels = [...current];
  for (const token of labelTokens(text)) {
    const label = normalizeSessionLabel(token);
    if (label === null) return { error: "invalid", token };
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.length > MAX_SESSION_LABELS
    ? { error: "too-many" }
    : { labels };
}

/** The first typed token the server would reject, for live validation. */
export function invalidSessionLabelToken(text: string): string | null {
  return (
    labelTokens(text).find((token) => normalizeSessionLabel(token) === null) ??
    null
  );
}

/** Suggestions not yet applied: known labels first, then common ones. */
export function sessionLabelSuggestions(
  applied: readonly string[],
  known: readonly string[] = [],
): string[] {
  const suggestions: string[] = [];
  for (const label of [...known, ...COMMON_SESSION_LABELS]) {
    if (!applied.includes(label) && !suggestions.includes(label))
      suggestions.push(label);
  }
  return suggestions;
}
