import type { ParsedGlossaryTable } from "./types.js";

interface VisiblePiece {
  code: boolean;
  required: boolean;
  text: string;
}

function decodeEntity(entity: string): string {
  const lower = entity.toLowerCase();
  if (lower === "&amp;") return "&";
  if (lower === "&lt;") return "<";
  if (lower === "&gt;") return ">";
  if (lower === "&quot;") return '"';
  if (lower === "&apos;" || lower === "&#39;") return "'";
  const decimal = /^&#(\d+);$/.exec(lower);
  const hexadecimal = /^&#x([\da-f]+);$/.exec(lower);
  const codePoint = decimal
    ? Number.parseInt(decimal[1] ?? "", 10)
    : hexadecimal
      ? Number.parseInt(hexadecimal[1] ?? "", 16)
      : Number.NaN;
  if (Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
    return String.fromCodePoint(codePoint);
  }
  return entity;
}

function decodeEntities(text: string): string {
  return text.replace(
    /&(?:#\d+|#x[\da-f]+|amp|lt|gt|quot|apos);/gi,
    decodeEntity,
  );
}

function delimiterLengthAt(text: string, index: number, char: "`"): number {
  let length = 0;
  while (text[index + length] === char) length += 1;
  return length;
}

function findClosingDelimiter(
  text: string,
  start: number,
  delimiter: string,
): number {
  return text.indexOf(delimiter, start);
}

function appendPiece(
  pieces: VisiblePiece[],
  text: string,
  required: boolean,
  code = false,
): void {
  if (!text) return;
  const previous = pieces.at(-1);
  if (previous?.required === required && previous.code === code) {
    previous.text += text;
  } else {
    pieces.push({ code, required, text });
  }
}

function codePointAt(text: string, index: number): string | undefined {
  const codePoint = text.codePointAt(index);
  return codePoint === undefined ? undefined : String.fromCodePoint(codePoint);
}

function codePointBefore(text: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const previous = text.charCodeAt(index - 1);
  const start =
    previous >= 0xdc00 &&
    previous <= 0xdfff &&
    index >= 2 &&
    text.charCodeAt(index - 2) >= 0xd800 &&
    text.charCodeAt(index - 2) <= 0xdbff
      ? index - 2
      : index - 1;
  return codePointAt(text, start);
}

function isWhitespace(char: string | undefined): boolean {
  return char === undefined || /\s/u.test(char);
}

function isPunctuation(char: string | undefined): boolean {
  return char !== undefined && /[\p{P}\p{S}]/u.test(char);
}

function delimiterCanOpen(
  text: string,
  index: number,
  delimiter: string,
): boolean {
  const previous = codePointBefore(text, index);
  const next = codePointAt(text, index + delimiter.length);
  const leftFlanking =
    !isWhitespace(next) &&
    (!isPunctuation(next) || isWhitespace(previous) || isPunctuation(previous));
  const rightFlanking =
    !isWhitespace(previous) &&
    (!isPunctuation(previous) || isWhitespace(next) || isPunctuation(next));
  return delimiter[0] === "_"
    ? leftFlanking && (!rightFlanking || isPunctuation(previous))
    : leftFlanking;
}

function delimiterCanClose(
  text: string,
  index: number,
  delimiter: string,
): boolean {
  const previous = codePointBefore(text, index);
  const next = codePointAt(text, index + delimiter.length);
  const leftFlanking =
    !isWhitespace(next) &&
    (!isPunctuation(next) || isWhitespace(previous) || isPunctuation(previous));
  const rightFlanking =
    !isWhitespace(previous) &&
    (!isPunctuation(previous) || isWhitespace(next) || isPunctuation(next));
  return delimiter[0] === "_"
    ? rightFlanking && (!leftFlanking || isPunctuation(next))
    : rightFlanking;
}

function findClosingMarkupDelimiter(
  text: string,
  start: number,
  end: number,
  delimiter: string,
): number {
  for (let index = start; index + delimiter.length <= end; index += 1) {
    if (text[index] === "\\") {
      index += 1;
      continue;
    }
    if (text[index] === "`") {
      const length = delimiterLengthAt(text, index, "`");
      const codeDelimiter = "`".repeat(length);
      const close = findClosingDelimiter(text, index + length, codeDelimiter);
      if (close >= 0 && close < end) {
        index = close + length - 1;
        continue;
      }
    }
    if (text.startsWith("<!--", index)) {
      const close = text.indexOf("-->", index + 4);
      if (close >= 0 && close < end) {
        index = close + 2;
        continue;
      }
    }
    if (
      text.startsWith(delimiter, index) &&
      delimiterCanClose(text, index, delimiter)
    ) {
      return index;
    }
  }
  return -1;
}

/** The emphasis or strikethrough delimiter that starts at `index`, if any. */
function markupDelimiterAt(text: string, index: number): string | null {
  if (text.startsWith("**", index)) return "**";
  if (text.startsWith("__", index)) return "__";
  if (text.startsWith("~~", index)) return "~~";
  const char = text[index];
  return char === "*" || char === "_" ? char : null;
}

interface InlineRange {
  markdown: string;
  end: number;
  /** Whether the enclosing markup already makes this text required. */
  required: boolean;
  pieces: VisiblePiece[];
}

/** One consumed construct: where scanning resumes, and whether it held bold. */
interface InlineStep {
  next: number;
  hasBold: boolean;
}

/** Where `closer` starts, or null when that is outside the range. */
function closingIndexInRange(
  range: InlineRange,
  closer: string,
  from: number,
): number | null {
  const close = range.markdown.indexOf(closer, from);
  return close >= 0 && close < range.end ? close : null;
}

function readEscape(range: InlineRange, index: number): InlineStep | null {
  if (index + 1 >= range.end) return null;
  appendPiece(range.pieces, range.markdown[index + 1] ?? "", range.required);
  return { next: index + 2, hasBold: false };
}

function readCodeSpan(range: InlineRange, index: number): InlineStep | null {
  const length = delimiterLengthAt(range.markdown, index, "`");
  const close = closingIndexInRange(range, "`".repeat(length), index + length);
  if (close === null) return null;
  let content = range.markdown
    .slice(index + length, close)
    .replace(/\s+/g, " ");
  if (
    content.startsWith(" ") &&
    content.endsWith(" ") &&
    content.trim().length > 0
  ) {
    content = content.slice(1, -1);
  }
  appendPiece(range.pieces, content, range.required, true);
  return { next: close + length, hasBold: false };
}

/** Emphasis, strong or strikethrough; an unmatched delimiter stays visible. */
function readEmphasis(range: InlineRange, index: number): InlineStep | null {
  const { markdown, end, required, pieces } = range;
  const delimiter = markupDelimiterAt(markdown, index);
  if (!delimiter) return null;
  const contentStart = index + delimiter.length;
  if (delimiterCanOpen(markdown, index, delimiter)) {
    const close = findClosingMarkupDelimiter(
      markdown,
      contentStart,
      end,
      delimiter,
    );
    if (close >= 0) {
      const strong = delimiter === "**" || delimiter === "__";
      const nestedHasBold = parseGlossaryInlineRange(
        markdown,
        contentStart,
        close,
        required || strong,
        pieces,
      );
      return {
        next: close + delimiter.length,
        hasBold: strong || nestedHasBold,
      };
    }
  }
  appendPiece(pieces, delimiter, required);
  return { next: contentStart, hasBold: false };
}

function skipHtmlComment(range: InlineRange, index: number): InlineStep | null {
  if (!range.markdown.startsWith("<!--", index)) return null;
  const close = closingIndexInRange(range, "-->", index + 4);
  return close === null ? null : { next: close + 3, hasBold: false };
}

/** Drop an HTML tag, or show the target of an autolink. */
function readAngleBrackets(
  range: InlineRange,
  index: number,
): InlineStep | null {
  const close = closingIndexInRange(range, ">", index + 1);
  if (close === null) return null;
  const inside = range.markdown.slice(index + 1, close);
  const isTag = /^\/?[A-Za-z][^>]*$/.test(inside);
  if (!isTag) {
    if (!/^(?:https?:\/\/|mailto:)/i.test(inside)) return null;
    appendPiece(range.pieces, inside, range.required);
  }
  return { next: close + 1, hasBold: false };
}

/** The index after a link label's `(destination)` or `[reference]`, if any. */
function skipLinkTarget(range: InlineRange, index: number): number {
  const opener = range.markdown[index];
  if (opener !== "(" && opener !== "[") return index;
  const close = closingIndexInRange(
    range,
    opener === "(" ? ")" : "]",
    index + 1,
  );
  return close === null ? index : close + 1;
}

/** Show the label of a link or image and drop its target. */
function readLink(range: InlineRange, index: number): InlineStep | null {
  const { markdown, required, pieces } = range;
  const bracket = markdown[index] === "!" ? index + 1 : index;
  if (markdown[bracket] !== "[") return null;
  const labelEnd = closingIndexInRange(range, "]", bracket + 1);
  if (labelEnd === null) return null;
  const nested = parseGlossaryInline(markdown.slice(bracket + 1, labelEnd));
  for (const piece of nested.pieces) {
    appendPiece(pieces, piece.text, required || piece.required, piece.code);
  }
  return {
    next: skipLinkTarget(range, labelEnd + 1),
    hasBold: nested.hasBold,
  };
}

function readEntity(range: InlineRange, index: number): InlineStep | null {
  const entity = /^&(?:#\d+|#x[\da-f]+|amp|lt|gt|quot|apos);/i.exec(
    range.markdown.slice(index, range.end),
  )?.[0];
  if (!entity) return null;
  appendPiece(range.pieces, decodeEntity(entity), range.required);
  return { next: index + entity.length, hasBold: false };
}

/** Consume the construct at `index`, or return null when it is literal text. */
function readInlineMarkup(
  range: InlineRange,
  index: number,
): InlineStep | null {
  switch (range.markdown[index]) {
    case "\\":
      return readEscape(range, index);
    case "`":
      return readCodeSpan(range, index);
    case "*":
    case "_":
    case "~":
      return readEmphasis(range, index);
    case "<":
      return skipHtmlComment(range, index) ?? readAngleBrackets(range, index);
    case "[":
    case "!":
      return readLink(range, index);
    case "&":
      return readEntity(range, index);
    default:
      return null;
  }
}

/**
 * Flatten the small inline-Markdown subset used by glossary cells while
 * retaining whether visible text came from strong emphasis.
 */
function parseGlossaryInlineRange(
  markdown: string,
  start: number,
  end: number,
  required: boolean,
  pieces: VisiblePiece[],
): boolean {
  const range: InlineRange = { markdown, end, required, pieces };
  let hasBold = false;
  let index = start;
  while (index < end) {
    const step = readInlineMarkup(range, index);
    if (step) {
      hasBold ||= step.hasBold;
      index = step.next;
    } else {
      appendPiece(pieces, markdown[index] ?? "", required);
      index += 1;
    }
  }
  return hasBold;
}

export function parseGlossaryInline(markdown: string): {
  hasBold: boolean;
  isCodeOnly: boolean;
  pieces: VisiblePiece[];
} {
  const pieces: VisiblePiece[] = [];
  const hasBold = parseGlossaryInlineRange(
    markdown,
    0,
    markdown.length,
    false,
    pieces,
  );
  const isCodeOnly =
    pieces.some((piece) => piece.code && piece.text.trim().length > 0) &&
    pieces.every((piece) => piece.code || piece.text.trim().length === 0);
  return { hasBold, isCodeOnly, pieces };
}

export function flattenGlossaryInlineMarkdown(markdown: string): string {
  const visible = parseGlossaryInline(markdown)
    .pieces.map((piece) => piece.text)
    .join("");
  return decodeEntities(visible).replace(/\s+/g, " ").trim();
}

/** Split comma alternatives without treating escaped/code/nested commas as separators. */
export function splitGlossaryAlternatives(markdown: string): string[] {
  const alternatives: string[] = [];
  let start = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let codeDelimiter = "";

  for (let index = 0; index < markdown.length; index += 1) {
    const char = markdown[index] ?? "";
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === "`") {
      const length = delimiterLengthAt(markdown, index, "`");
      const delimiter = "`".repeat(length);
      if (!codeDelimiter) codeDelimiter = delimiter;
      else if (codeDelimiter === delimiter) codeDelimiter = "";
      index += length - 1;
      continue;
    }
    if (codeDelimiter) continue;
    const markupDelimiter = markupDelimiterAt(markdown, index);
    if (markupDelimiter && delimiterCanOpen(markdown, index, markupDelimiter)) {
      const close = findClosingMarkupDelimiter(
        markdown,
        index + markupDelimiter.length,
        markdown.length,
        markupDelimiter,
      );
      if (close >= 0) {
        index = close + markupDelimiter.length - 1;
        continue;
      }
    }
    if (char === "[") bracketDepth += 1;
    else if (char === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (char === "(") parenDepth += 1;
    else if (char === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (char === "," && bracketDepth === 0 && parenDepth === 0) {
      alternatives.push(markdown.slice(start, index).trim());
      start = index + 1;
    }
  }
  alternatives.push(markdown.slice(start).trim());
  return alternatives;
}

function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  const cells: string[] = [];
  let current = "";
  let codeDelimiter = "";
  let escaped = false;
  const start = trimmed.startsWith("|") ? 1 : 0;
  const end =
    trimmed.endsWith("|") && !trimmed.endsWith("\\|")
      ? trimmed.length - 1
      : trimmed.length;

  for (let index = start; index < end; index += 1) {
    const char = trimmed[index] ?? "";
    if (escaped) {
      current += `\\${char}`;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "`") {
      const length = delimiterLengthAt(trimmed, index, "`");
      const delimiter = "`".repeat(length);
      if (!codeDelimiter) codeDelimiter = delimiter;
      else if (codeDelimiter === delimiter) codeDelimiter = "";
      current += delimiter;
      index += length - 1;
      continue;
    }
    if (char === "|" && !codeDelimiter) {
      cells.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (escaped) current += "\\";
  cells.push(current.trim());
  return cells.length >= 2 ? cells : null;
}

function isDelimiterRow(cells: readonly string[]): boolean {
  return cells.length >= 2 && cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

interface MarkdownFence {
  char: "`" | "~";
  length: number;
}

function fenceRun(line: string): {
  char: "`" | "~";
  length: number;
  remainder: string;
} | null {
  const indent = /^ {0,3}/.exec(line)?.[0].length ?? 0;
  const char = line[indent];
  if (char !== "`" && char !== "~") return null;
  let length = 0;
  while (line[indent + length] === char) length += 1;
  return {
    char,
    length,
    remainder: line.slice(indent + length),
  };
}

function tableEligibleLines(lines: readonly string[]): boolean[] {
  const eligible: boolean[] = [];
  let fence: MarkdownFence | null = null;

  for (const line of lines) {
    if (fence) {
      const run = fenceRun(line);
      if (
        run?.char === fence.char &&
        run.length >= fence.length &&
        run.remainder.trim() === ""
      ) {
        fence = null;
      }
      eligible.push(false);
      continue;
    }

    if (/^(?: {4}|\t)/.test(line)) {
      eligible.push(false);
      continue;
    }

    const run = fenceRun(line);
    if (
      run &&
      run.length >= 3 &&
      (run.char === "~" || !run.remainder.includes("`"))
    ) {
      fence = { char: run.char, length: run.length };
      eligible.push(false);
      continue;
    }
    eligible.push(true);
  }
  return eligible;
}

/** Parse rows from the first Markdown table in a glossary document. */
export function parseFirstGlossaryTable(
  markdown: string,
): ParsedGlossaryTable | null {
  const lines = markdown.split(/\r?\n/);
  const eligible = tableEligibleLines(lines);
  for (let index = 0; index + 1 < lines.length; index += 1) {
    if (!eligible[index] || !eligible[index + 1]) continue;
    const header = splitTableRow(lines[index] ?? "");
    const delimiter = splitTableRow(lines[index + 1] ?? "");
    if (!header || !delimiter || !isDelimiterRow(delimiter)) continue;
    if (header.length !== delimiter.length || header.length < 2) continue;

    const rows: ParsedGlossaryTable["rows"] = [];
    for (let rowIndex = index + 2; rowIndex < lines.length; rowIndex += 1) {
      if (!eligible[rowIndex]) break;
      const cells = splitTableRow(lines[rowIndex] ?? "");
      if (!cells) break;
      while (cells.length < header.length) cells.push("");
      rows.push({
        cellsMarkdown: cells,
        definitionMarkdown: cells[1] ?? "",
        rowOrder: rows.length,
        sourceLine: rowIndex + 1,
        termMarkdown: cells[0] ?? "",
      });
    }
    return { rows, startLine: index + 1 };
  }
  return null;
}
