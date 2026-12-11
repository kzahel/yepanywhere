/** The offset at which each line of `source` starts, plus its length as a final entry. */
export function sourceLineStartOffsets(source: string): number[] {
  const starts = [0];
  let newline = source.indexOf("\n");
  while (newline >= 0) {
    starts.push(newline + 1);
    newline = source.indexOf("\n", newline + 1);
  }
  if (starts[starts.length - 1] !== source.length) {
    starts.push(source.length);
  }
  return starts;
}
