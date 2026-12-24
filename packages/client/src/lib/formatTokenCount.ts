export interface TokenCountFormat {
  /** Counts below this are written out in full. `Infinity` never abbreviates. */
  exactBelow?: number;
  /** Decimals shown on thousands; narrow surfaces drop the one decimal. */
  thousandsDigits?: 0 | 1;
}

/** A token count for display: "850", "34.5K", "2.5M". */
export function formatTokenCount(
  tokens: number,
  { exactBelow = 1_000, thousandsDigits = 1 }: TokenCountFormat = {},
): string {
  if (tokens < exactBelow) {
    return tokens.toLocaleString(undefined, { maximumFractionDigits: 0 });
  }
  const thousands = (tokens / 1_000).toFixed(thousandsDigits);
  // Just under a million rounds up to "1000K"; carry it into millions.
  if (Number(thousands) < 1_000) return `${thousands}K`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}
