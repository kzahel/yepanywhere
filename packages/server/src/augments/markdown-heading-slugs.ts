import type { Token } from "markdown-it";

/** GitHub's heading slug: lowercase, punctuation dropped, spaces to `-`. */
function headingSlugBase(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/** Repeated slugs become `x-1`, `x-2`, skipping any already taken. */
export class HeadingSlugger {
  private readonly occurrences = new Map<string, number>();

  slug(base: string): string {
    let slug = base;
    while (this.occurrences.has(slug)) {
      const count = (this.occurrences.get(base) ?? 0) + 1;
      this.occurrences.set(base, count);
      slug = `${base}-${count}`;
    }
    this.occurrences.set(slug, 0);
    return slug;
  }
}

/** Heading text as a reader sees it, including inline code. */
function inlinePlainText(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      if (token.type === "text" || token.type === "code_inline") {
        return token.content;
      }
      if (token.type === "softbreak" || token.type === "hardbreak") {
        return " ";
      }
      return token.children ? inlinePlainText(token.children) : "";
    })
    .join("");
}

export function headingSlugBaseAt(
  tokens: readonly Token[],
  index: number,
): string {
  const inline = tokens[index + 1];
  return inline?.type === "inline"
    ? headingSlugBase(inlinePlainText(inline.children ?? []))
    : "";
}
