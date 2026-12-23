import type { ContentBlock } from "./message.js";

export function isLoopbackHostname(hostname: string): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

/** Local app and artifact URLs in a tool result's text, in output order. */
export function localAppUrls(content: ContentBlock["content"]): string[] {
  if (Array.isArray(content))
    return content.flatMap((block) =>
      block.type === "text" ? localAppUrls(block.text) : [],
    );
  if (typeof content !== "string" || !content.includes("://")) return [];
  const urls: string[] = [];
  for (const match of content.matchAll(/https?:\/\/[^\s<>"'`\\]+/gi)) {
    let end = match[0].length;
    while ("),.;".includes(match[0].charAt(end - 1))) end -= 1;
    const raw = match[0].slice(0, end);
    if (/\$\{|\$%7b/i.test(raw)) continue;
    try {
      const url = new URL(raw);
      if (isLoopbackHostname(url.hostname) || url.pathname.startsWith("/a/"))
        urls.push(raw);
    } catch {
      // A URL-looking fragment in tool text need not be a valid URL.
    }
  }
  return urls;
}
