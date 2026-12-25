export type QuoteEscaping = "literal" | "backslash";

export interface ScanBudget {
  remaining: number;
}

export interface AssistantDirective {
  name: string;
  label?: string;
  attributes: Map<string, string>;
  raw: string;
  end: number;
}

const NAME_CHAR = /[a-z0-9_-]/i;
const LETTER = /[a-z]/i;

function scanLabel(read: (position: number) => string, start: number): number {
  let depth = 1;
  let codeTicks = 0;
  let replayFrom = 0;
  let position = start;
  for (;;) {
    const ch = read(position++);
    if (!ch || ch === "\r" || ch === "\n") {
      if (!codeTicks) return -1;
      // An unmatched code span is literal. Replay with the same allowance.
      position = replayFrom;
      codeTicks = 0;
      continue;
    }
    if (ch === "\x60") {
      const first = position - 1;
      while (read(position) === "\x60") position++;
      const ticks = position - first;
      if (!codeTicks) {
        codeTicks = ticks;
        replayFrom = position;
      } else if (ticks === codeTicks) {
        codeTicks = 0;
      }
    } else if (!codeTicks) {
      if (ch === "\\") {
        const escaped = read(position++);
        if (!escaped || escaped === "\r" || escaped === "\n") return -1;
      } else if (ch === "[") {
        depth++;
      } else if (ch === "]" && --depth === 0) {
        return position - 1;
      }
    }
  }
}

/** Read a quoted value from just after its opening quote to past its closing one. */
function scanQuotedValue(
  source: string,
  read: (position: number) => string,
  start: number,
  quote: string,
  escaping: QuoteEscaping,
  onUnclosedQuote?: (end: number) => void,
): { value: string; end: number } | null {
  let pos = start;
  let hasEscapes = false;
  for (;;) {
    const ch = read(pos);
    if (ch === quote) break;
    if (!ch || ch === "\r" || ch === "\n") {
      if (ch || pos === source.length) onUnclosedQuote?.(pos);
      return null;
    }
    if (ch === "\\" && escaping === "backslash" && read(pos + 1) === quote) {
      pos++;
      hasEscapes = true;
    }
    pos++;
  }
  const value = source.slice(start, pos);
  return {
    value: hasEscapes ? value.replaceAll("\\" + quote, quote) : value,
    end: pos + 1,
  };
}

/** Parse Codex assistant_directives.rs syntax with a shared UTF-16 scan budget. */
export function parseAssistantDirectiveWithBudget(
  source: string,
  escaping: QuoteEscaping,
  budget: ScanBudget,
  onUnclosedQuote?: (end: number) => void,
): AssistantDirective | null {
  const read = (position: number): string => {
    if (budget.remaining <= 0) return "";
    budget.remaining--;
    return source.charAt(position);
  };
  let pos = 0;
  while (pos < 4 && read(pos) === ":") pos++;
  if (pos === 0 || pos === 4 || !LETTER.test(read(pos))) return null;

  const nameStart = pos++;
  let ch = read(pos);
  while (NAME_CHAR.test(ch)) ch = read(++pos);
  const name = source.slice(nameStart, pos);
  let label: string | undefined;
  if (ch === "[" && name === "codex-followup") {
    const end = scanLabel(read, pos + 1);
    if (end < 0) return null;
    label = source.slice(pos + 1, end);
    pos = end + 1;
    ch = read(pos);
  }
  if (ch !== "{") return null;

  const skipSpace = (): string => {
    let ch = read(pos);
    while (ch === " " || ch === "\t") ch = read(++pos);
    return ch;
  };
  const attributes = new Map<string, string>();
  pos++;
  for (;;) {
    ch = skipSpace();
    if (ch === "}") {
      const end = pos + 1;
      return { name, label, attributes, raw: source.slice(0, end), end };
    }
    const keyStart = pos;
    while (NAME_CHAR.test(ch)) ch = read(++pos);
    const key = source.slice(keyStart, pos);
    if (!key || attributes.has(key) || skipSpace() !== "=") return null;
    pos++;
    ch = skipSpace();
    if (ch === '"' || ch === "'") {
      const quoted = scanQuotedValue(
        source,
        read,
        pos + 1,
        ch,
        escaping,
        onUnclosedQuote,
      );
      if (!quoted) return null;
      attributes.set(key, quoted.value);
      pos = quoted.end;
    } else {
      const start = pos;
      while (ch && !/[ \t}\r\n]/.test(ch)) ch = read(++pos);
      if (pos === start || !ch || ch === "\r" || ch === "\n") return null;
      attributes.set(key, source.slice(start, pos));
    }
  }
}

const LEGACY_FILE_CITATION =
  /^【(?:F:)?([^【】†\r\n]{1,1024})†L(\d{1,7})(?:-L(\d{1,7}))?】/;

export function parseLegacyFileLineCitation(source: string) {
  const match = LEGACY_FILE_CITATION.exec(source);
  if (!match) return null;
  const [raw, path, start, end] = match;
  return {
    path: path!,
    lineStart: Number(start),
    lineEnd: end === undefined ? undefined : Number(end),
    end: raw.length,
  };
}
