import type MarkdownIt from "markdown-it";
import type { StateCore } from "markdown-it";

/**
 * Bracket math owns its pipes inside a Markdown table row.
 *
 * A pipe table splits each row at every unescaped `|` before any inline
 * syntax is read, so `\(|x|\)` in a cell would be cut into three cells.
 * On the rows of a pipe table this rewrites a `|` inside `\(...\)` to the
 * equivalent `\vert ` and `\|` to `\Vert `, leaving the formula with no
 * pipe for the table to split at. Code and dollar math are untouched: a `$`
 * is too often a price, so a pipe there still needs `\|`.
 *
 * Contract: `~/agents/topics/markdown-math.md`. The repository web view
 * there (`gfm_math` in its `repo_view.py`) applies the same rule.
 */

const QUOTE_PREFIX = String.raw`(?:\s*>)*\s*`;
const CODE_FENCE = new RegExp(`^${QUOTE_PREFIX}(\`{3,}|~{3,})`);
const TABLE_DELIMITER_ROW = new RegExp(
  String.raw`^${QUOTE_PREFIX}\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$`,
);

function tableRows(lines: readonly string[]): Set<number> {
  const rows = new Set<number>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const header = lines[i - 1] ?? "";
    if (!header.includes("|") || !TABLE_DELIMITER_ROW.test(line)) continue;
    rows.add(i - 1).add(i);
    for (let j = i + 1; j < lines.length; j++) {
      const body = lines[j] ?? "";
      if (!body.trim() || !body.includes("|")) break;
      rows.add(j);
    }
  }
  return rows;
}

function mathWithoutPipes(tex: string): string {
  let out = "";
  for (let i = 0; i < tex.length; i++) {
    if (tex.startsWith("\\|", i)) {
      out += "\\Vert ";
      i++;
    } else if (tex[i] === "\\" && i + 1 < tex.length) {
      out += tex.slice(i, i + 2);
      i++;
    } else {
      out += tex[i] === "|" ? "\\vert " : tex[i];
    }
  }
  return out;
}

function protectRow(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      // A code span closes at a run of the same length.
      let run = 1;
      while (line[i + run] === "`") run++;
      const close = new RegExp(`(?<!\`)\`{${run}}(?!\`)`, "g");
      close.lastIndex = i + run;
      const found = close.exec(line);
      const end = found ? found.index + run : line.length;
      out += line.slice(i, end);
      i = end;
      continue;
    }
    // An escaped parenthesis against or across a link label is a citation
    // from an extracted paper, not a formula.
    const end = line.startsWith("\\(", i) ? line.indexOf("\\)", i + 2) : -1;
    if (
      end >= 0 &&
      line[i - 1] !== "[" &&
      line[end + 2] !== "]" &&
      !line.slice(i, end).includes("](")
    ) {
      out += `\\(${mathWithoutPipes(line.slice(i + 2, end))}\\)`;
      i = end + 2;
      continue;
    }
    if (line[i] === "\\" && i + 1 < line.length) {
      out += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    out += line[i];
    i++;
  }
  return out;
}

/** `markdown` with every pipe inside table-row math rewritten; lines keep their numbers. */
export function protectTableMathPipes(markdown: string): string {
  if (!markdown.includes("|")) return markdown;
  const lines = markdown.split("\n");
  const rows = tableRows(lines);
  if (rows.size === 0) return markdown;
  let fence = "";
  return lines
    .map((line, index) => {
      const match = CODE_FENCE.exec(line);
      const opened = match?.[1];
      if (fence) {
        const closes =
          opened !== undefined &&
          opened[0] === fence[0] &&
          opened.length >= fence.length &&
          line.slice(match?.[0].length).trim() === "";
        if (closes) fence = "";
        return line;
      }
      if (opened) {
        fence = opened;
        return line;
      }
      return rows.has(index) ? protectRow(line) : line;
    })
    .join("\n");
}

/** Run the rewrite on a document's source before its blocks are parsed. */
export function installTableMathPipes(
  markdown: InstanceType<typeof MarkdownIt>,
): void {
  markdown.core.ruler.before(
    "block",
    "ya_table_math_pipes",
    (state: StateCore) => {
      state.src = protectTableMathPipes(state.src);
    },
  );
}
