type Column = { name: number; type: number; value: number; preferred: number };
export type HeaderOffset = { name: number; type: number };
type Group = { widths: number[]; offsets?: HeaderOffset[] };

// Subtracting preceding label widths turns the no-overlap constraint into
// sorted positions. Pool adjacent violators to minimize squared distance
// from the column centers, with types inside their cells and names allowed
// into the adjacent cells. Measured widths already include a reading gap.
function centerHeaders(columns: Column[], widths: number[]) {
  const offsets = columns.map(() => ({ name: 0, type: 0 }));
  for (const parity of [0, 1]) {
    const blocks: {
      first: number;
      last: number;
      sum: number;
      weight: number;
      low: number;
      high: number;
      x: number;
    }[] = [];
    const origins: number[] = [];
    let origin = 0;
    columns.forEach((column, i) => {
      const name = i % 2 === parity;
      const size = name ? column.name : column.type;
      const slack = widths[i]! - size;
      origins.push(origin);
      const weight = name ? 4 : 1;
      const target = origin + slack / 2;
      const block = {
        first: i,
        last: i,
        sum: weight * target,
        weight,
        low: origin - (name ? (widths[i - 1] ?? 0) : 0),
        high: origin + slack + (name ? (widths[i + 1] ?? 0) : 0),
        x: target,
      };
      block.x = Math.max(block.low, Math.min(block.high, target));
      while (blocks.length && blocks.at(-1)!.x > block.x) {
        const left = blocks.pop()!;
        block.first = left.first;
        block.sum += left.sum;
        block.weight += left.weight;
        block.low = Math.max(block.low, left.low);
        block.high = Math.min(block.high, left.high);
        block.x = Math.max(
          block.low,
          Math.min(block.high, block.sum / block.weight),
        );
      }
      blocks.push(block);
      origin += slack;
    });
    for (const { first, last, x } of blocks)
      for (let i = first; i <= last; i++)
        offsets[i]![i % 2 === parity ? "name" : "type"] = x - origins[i]!;
  }
  return offsets;
}

// Widths include the cell's inline padding, including the gap between labels.
function sizeGroup(columns: Column[], budget: number): Group {
  const widths = columns.map((c) => Math.max(c.preferred, c.type));
  // Pack both header lines from their earliest legal positions to find
  // enough width. The centering pass can then choose where in that space
  // each label sits, including a last name that borrows from its left.
  const ends = [0, 0];
  let start = 0;
  columns.forEach((column, i) => {
    for (const lane of [0, 1]) {
      const name = i % 2 === lane;
      const earliest = Math.max(
        ends[lane]!,
        start - (name ? (widths[i - 1] ?? 0) : 0),
      );
      ends[lane] = earliest + (name ? column.name : column.type);
      const rightRoom = name ? (widths[i + 1] ?? 0) : 0;
      widths[i] = Math.max(widths[i]!, ends[lane]! - start - rightRoom);
    }
    start += widths[i]!;
  });
  let left = budget - widths.reduce((a, b) => a + b, 0);
  // Spend room on unwrapped data before giving it back to the headings.
  for (const target of ["value", "name"] as const) {
    const growing = columns
      .map((c, i) => ({ i, need: c[target] - widths[i]! }))
      .filter((c) => c.need > 0)
      .sort((a, b) => a.need - b.need);
    growing.forEach(({ i, need }, index) => {
      const extra = Math.max(
        0,
        Math.min(need, Math.floor(left / (growing.length - index))),
      );
      widths[i]! += extra;
      left -= extra;
    });
  }
  return {
    widths,
    offsets: columns.some((c, i) => c.name > widths[i]!)
      ? centerHeaders(columns, widths)
      : undefined,
  };
}

export function sampleColumnGroups(ruler: HTMLTableElement, available: number) {
  const [rowNumber, ...headers] = Array.from(ruler.rows[0]!.cells);
  const numberWidth = Math.ceil(rowNumber!.getBoundingClientRect().width);
  const em = parseFloat(getComputedStyle(ruler).fontSize);
  const columns = headers.map((th) => {
    const style = getComputedStyle(th);
    const padding =
      Math.ceil(
        parseFloat(style.paddingLeft) + parseFloat(style.paddingRight),
      ) + 2;
    const width = (el: Element) =>
      Math.ceil(el.getBoundingClientRect().width) + padding;
    const value = Math.ceil(th.getBoundingClientRect().width);
    return {
      name: width(th.querySelector("strong")!),
      type: width(th.querySelector("small")!),
      value,
      preferred: Math.min(value, Math.ceil(12 * em) + padding),
    };
  });
  const fits = (group: Group, budget: number) =>
    group.widths.reduce((a, b) => a + b, 0) <= budget;
  const whole = sizeGroup(columns, available);
  if (fits(whole, available)) return { numberWidth, groups: [whole] };
  // Try a narrower measure before splitting. Very long values still get
  // several words per line when there is room left after fitting headers.
  const compact = sizeGroup(
    columns.map((c) => ({
      ...c,
      preferred: Math.min(c.preferred, Math.ceil(4 * em)),
    })),
    available,
  );
  if (fits(compact, available)) return { numberWidth, groups: [compact] };
  if (columns.length === 1)
    return { numberWidth, groups: [{ widths: [available] }] };
  const budget = Math.max(1, available - numberWidth);
  const groups: Group[] = [];
  for (let start = 0; start < columns.length; ) {
    let end = start + 1;
    let group = sizeGroup(columns.slice(start, end), budget);
    while (end < columns.length) {
      const next = sizeGroup(columns.slice(start, end + 1), budget);
      if (!fits(next, budget)) break;
      group = next;
      end++;
    }
    if (group.widths.length === 1)
      group.widths[0] = Math.min(group.widths[0]!, budget);
    groups.push(group);
    start = end;
  }
  return { numberWidth, groups };
}
