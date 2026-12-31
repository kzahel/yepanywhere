/** Choose the exact provider-bound prefix for one delivery. */
export function resolveDeliverySpeechPrefix({
  configuredPrefix,
  speechTriggered,
  recentSpeech,
}: {
  configuredPrefix: string | null;
  speechTriggered: boolean;
  recentSpeech: boolean;
}): string | null {
  if (!configuredPrefix) return null;
  return speechTriggered || recentSpeech ? configuredPrefix : null;
}

/** Quoted lines that text starts with, and the empty ones after them. */
const LEADING_QUOTE = /^(?: {0,3}>.*(?:\n|$))+\n*/;

/**
 * Apply a resolved prefix once, with one separator before non-empty text. It
 * goes after a quote the text starts with: those words were not dictated, and
 * a reply is matched to its question by the quote.
 */
export function prependSpeechMessagePrefix(
  text: string,
  prefix: string | null,
): string {
  const trimmed = text.trim();
  if (!prefix) return trimmed;
  const quote = LEADING_QUOTE.exec(trimmed)?.[0] ?? "";
  const words = trimmed.slice(quote.length);
  if (quote && words) return `${quote}${prefix} ${words}`;
  return trimmed ? `${prefix} ${trimmed}` : prefix;
}

/** Short visual label; the owning button exposes the exact prefix accessibly. */
export function getSpeechPrefixCueLabel(prefix: string): string {
  const bracketed = /^\[([^\]]+)\]$/.exec(prefix);
  return bracketed?.[1] ?? prefix;
}
