import type { ContentBlock } from "./message.js";

export function isLoopbackHostname(hostname: string): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

function trimTrailingUrlPunctuation(raw: string): string {
  let end = raw.length;
  let openParens = 0;
  let closeParens = 0;
  let openBrackets = 0;
  let closeBrackets = 0;
  for (let i = 0; i < end; i += 1) {
    const c = raw.charAt(i);
    if (c === "(") openParens += 1;
    else if (c === ")") closeParens += 1;
    else if (c === "[") openBrackets += 1;
    else if (c === "]") closeBrackets += 1;
  }
  while (end > 0) {
    const ch = raw.charAt(end - 1);
    if (".,;:!?".includes(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ")" && closeParens > openParens) {
      closeParens -= 1;
      end -= 1;
      continue;
    }
    if (ch === "]" && closeBrackets > openBrackets) {
      closeBrackets -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return raw.slice(0, end);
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
    const raw = trimTrailingUrlPunctuation(match[0]);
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
