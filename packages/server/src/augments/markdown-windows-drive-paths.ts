import type { StateCore } from "markdown-it";
import { isWindowsDriveAbsolutePath } from "./markdown-destination-path.js";
import { sourceLineStartOffsets } from "./source-lines.js";

interface RawMarkdownDestination {
  enclosed: boolean;
  pathStart: number;
}

function findRawWindowsDriveDestination(
  raw: string,
  kind: "definition" | "inline",
): RawMarkdownDestination | null {
  const match =
    kind === "definition"
      ? /^ {0,3}\[(?:\\.|[^\]\\])+\]:[ \t]*(<?)([A-Za-z]:[\\/])/.exec(raw)
      : /\]\([ \t]*(<?)([A-Za-z]:[\\/])/.exec(raw);
  if (!match || match.index === undefined) {
    return null;
  }

  const drivePrefix = match[2];
  if (!drivePrefix) {
    return null;
  }

  return {
    enclosed: match[1] === "<",
    pathStart: match.index + match[0].length - drivePrefix.length,
  };
}

function canonicalizeRawWindowsDriveDestination(
  raw: string,
  kind: "definition" | "inline",
): string | null {
  const destination = findRawWindowsDriveDestination(raw, kind);
  if (!destination) {
    return null;
  }

  let pathEnd = destination.pathStart;
  let parenthesisDepth = 0;
  while (pathEnd < raw.length) {
    const character = raw[pathEnd];
    if (destination.enclosed) {
      if (character === ">") break;
    } else {
      if (/\s/.test(character ?? "") && parenthesisDepth === 0) break;
      if (character === "(") {
        parenthesisDepth += 1;
      } else if (character === ")") {
        if (parenthesisDepth === 0) break;
        parenthesisDepth -= 1;
      }
    }
    pathEnd += 1;
  }

  const filePath = raw.slice(destination.pathStart, pathEnd);
  if (!filePath.includes("\\") || !isWindowsDriveAbsolutePath(filePath)) {
    return null;
  }

  return filePath.replace(/\\+/g, "/");
}

function repairWindowsDriveInlineDestinations(source: string): string {
  let result = "";
  let cursor = 0;

  while (cursor < source.length) {
    if (source[cursor] === "`") {
      let markerEnd = cursor + 1;
      while (source[markerEnd] === "`") markerEnd += 1;
      const marker = source.slice(cursor, markerEnd);
      const closing = source.indexOf(marker, markerEnd);
      if (closing >= 0) {
        const end = closing + marker.length;
        result += source.slice(cursor, end);
        cursor = end;
        continue;
      }
      result += marker;
      cursor = markerEnd;
      continue;
    }

    const remainder = source.slice(cursor);
    const destination = findRawWindowsDriveDestination(remainder, "inline");
    if (!destination) {
      result += remainder;
      break;
    }

    const nextBacktick = source.indexOf("`", cursor);
    if (nextBacktick >= 0 && nextBacktick - cursor < destination.pathStart) {
      result += source.slice(cursor, nextBacktick);
      cursor = nextBacktick;
      continue;
    }

    const corrected = canonicalizeRawWindowsDriveDestination(
      remainder,
      "inline",
    );
    if (!corrected) {
      result += remainder;
      break;
    }

    const pathStart = cursor + destination.pathStart;
    let pathEnd = pathStart;
    let parenthesisDepth = 0;
    while (pathEnd < source.length) {
      const character = source[pathEnd];
      if (destination.enclosed) {
        if (character === ">") break;
      } else {
        if (/\s/.test(character ?? "") && parenthesisDepth === 0) break;
        if (character === "(") {
          parenthesisDepth += 1;
        } else if (character === ")") {
          if (parenthesisDepth === 0) break;
          parenthesisDepth -= 1;
        }
      }
      pathEnd += 1;
    }

    result += source.slice(cursor, pathStart);
    result += corrected;
    cursor = pathEnd;
  }

  return result;
}

/**
 * Repair drive-letter destinations before markdown-it consumes backslash
 * escapes. Block parsing has already excluded fenced/indented code; the inline
 * scanner additionally skips matching backtick spans.
 */
export function repairWindowsDriveMarkdownDestinations(state: StateCore): void {
  const seenReferences = new Set<string>();
  let lineStarts: number[] | undefined;

  for (const token of state.tokens) {
    if (token.type === "inline") {
      token.content = repairWindowsDriveInlineDestinations(token.content);
      continue;
    }

    if (token.type !== "reference_definition" || !token.map) continue;
    const label = token.meta?.label;
    if (typeof label !== "string" || seenReferences.has(label)) continue;
    seenReferences.add(label);

    lineStarts ??= sourceLineStartOffsets(state.src);
    const start = lineStarts[token.map[0]] ?? state.src.length;
    const end = lineStarts[token.map[1]] ?? state.src.length;
    const raw = state.src.slice(start, end);
    const corrected = canonicalizeRawWindowsDriveDestination(raw, "definition");
    const reference = state.env.references?.[label];
    if (corrected && reference) {
      reference.href = corrected;
    }
  }
}
