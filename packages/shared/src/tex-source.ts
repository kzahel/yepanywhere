/** Attribute carrying a rendered formula's authored TeX, delimiters included. */
export const TEX_SOURCE_ATTRIBUTE = "data-tex-source";

/**
 * Record the authored TeX source on the outermost element of KaTeX output.
 * The visual HTML is unreadable as text, so copy and quote use this instead.
 */
export function attachTexSource(
  html: string,
  opening: string,
  tex: string,
): string {
  const closing =
    opening === "\\[" ? "\\]" : opening === "\\(" ? "\\)" : opening;
  const body = tex.trim();
  const gap = body.includes("\n") ? "\n" : "";
  const value = `${opening}${gap}${body}${gap}${closing}`
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\n/g, "&#10;");
  return html.replace(
    /^<\w+/,
    (tag) => `${tag} ${TEX_SOURCE_ATTRIBUTE}="${value}"`,
  );
}
