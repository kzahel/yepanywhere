import { TEX_SOURCE_ATTRIBUTE } from "@yep-anywhere/shared/tex-source";

const FORMULA_SELECTOR = `[${TEX_SOURCE_ATTRIBUTE}]`;
/** Typeset copy of prose math; its authored text is always beside it. */
export const TYPESET_PROSE_MATH_SELECTOR = ".ya-umath__tex";
const PROSE_MATH_SELECTOR = ".ya-umath";

const MASK_START = 0xe000;
const MASK_END = 0xf8ff;

export function getTexSource(element: Element): string | null {
  return element.getAttribute(TEX_SOURCE_ATTRIBUTE);
}

export function closestFormula(node: Node): Element | null {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest(FORMULA_SELECTOR) ?? null;
}

function closestIndivisibleMath(node: Node): Element | null {
  const element = node instanceof Element ? node : node.parentElement;
  return (
    element
      ?.closest(TYPESET_PROSE_MATH_SELECTOR)
      ?.closest(PROSE_MATH_SELECTOR) ?? closestFormula(node)
  );
}

/** A formula has no partial source, so a boundary inside one takes it whole. */
export function expandRangeOverFormulas(range: Range): Range {
  const expanded = range.cloneRange();
  if (range.collapsed) return expanded;
  const first = closestIndivisibleMath(range.startContainer);
  const last = closestIndivisibleMath(range.endContainer);
  if (first) expanded.setStartBefore(first);
  if (last) expanded.setEndAfter(last);
  return expanded;
}

/** Replace typeset math in a cloned selection with its authored source. */
export function restoreFormulaSources(fragment: ParentNode): void {
  for (const typeset of fragment.querySelectorAll(TYPESET_PROSE_MATH_SELECTOR))
    typeset.remove();
  for (const formula of fragment.querySelectorAll(FORMULA_SELECTOR))
    formula.textContent = getTexSource(formula);
}

export function collectFormulaSources(element: ParentNode): string[] {
  const sources = new Set<string>();
  for (const formula of element.querySelectorAll(FORMULA_SELECTOR)) {
    const source = getTexSource(formula);
    if (source) sources.add(source);
  }
  return [...sources];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Match a formula as authored, where line breaks can carry blockquote or list
 * indentation and a table cell can spell `\vert` as `|` or `\|`.
 */
function authoredFormulaPattern(formula: string): RegExp {
  const width = /^(?:\$\$|\\[[(])/.test(formula) ? 2 : 1;
  const body = formula
    .slice(width, -width)
    .trim()
    .split(/(\\[vV]ert\b\s*|\\?\||\s+)/)
    .map((part, index) => {
      if (index % 2 === 0) return escapeRegExp(part);
      if (part.trim()) return String.raw`(?:\\[vV]ert\b|\\?\|)\s*`;
      return part.includes("\n") ? String.raw`[\s>]*` : String.raw`\s*`;
    })
    .join("");
  return new RegExp(
    `${escapeRegExp(formula.slice(0, width))}[\\s>]*${body}[\\s>]*${escapeRegExp(formula.slice(-width))}`,
  );
}

export interface FormulaMask {
  source: string;
  mask: (text: string) => string;
  unmask: (text: string) => string;
}

/**
 * Stand one private-use character in for each formula, so Markdown matching
 * never reads TeX as emphasis, links, escapes or list markers.
 */
export function maskFormulas(
  source: string,
  formulas: readonly string[],
): FormulaMask {
  const entries: { formula: string; authored: string; char: string }[] = [];
  let masked = source;
  let code = MASK_START;
  // Longest first: `$x$` also occurs inside `$$x$$`.
  for (const formula of [...formulas].sort((a, b) => b.length - a.length)) {
    const authored = masked.includes(formula)
      ? formula
      : authoredFormulaPattern(formula).exec(masked)?.[0];
    if (!authored) continue;
    while (code <= MASK_END && source.includes(String.fromCharCode(code)))
      code += 1;
    if (code > MASK_END) break;
    const char = String.fromCharCode(code++);
    entries.push({ formula, authored, char });
    masked = masked.replaceAll(authored, () => char);
  }
  return {
    source: masked,
    mask: (text) =>
      entries.reduce(
        (result, { formula, char }) => result.replaceAll(formula, () => char),
        text,
      ),
    unmask: (text) =>
      entries.reduce(
        (result, { authored, char }) => result.replaceAll(char, () => authored),
        text,
      ),
  };
}
