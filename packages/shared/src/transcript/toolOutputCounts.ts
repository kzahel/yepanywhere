/** Non-blank output lines, as tool summaries report them. */
export function countOutputLines(text: string): number {
  return text.split("\n").filter(Boolean).length;
}

/** Lines of plain search output that carry a line-number prefix. */
export function countGrepMatches(content: string | undefined): number {
  if (!content) {
    return 0;
  }
  return content.split("\n").filter((line) => /(^|:)\d+:/.test(line)).length;
}
