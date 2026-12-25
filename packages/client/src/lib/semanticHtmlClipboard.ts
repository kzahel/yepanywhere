import {
  expandRangeOverFormulas,
  getTexSource,
  TYPESET_PROSE_MATH_SELECTOR,
} from "./mathSelectionSource";
import { getVisibleSelectionText } from "./selectionClipboard";

const SEMANTIC_ELEMENTS = new Set([
  "A",
  "ABBR",
  "B",
  "BLOCKQUOTE",
  "BR",
  "CAPTION",
  "CITE",
  "CODE",
  "COL",
  "COLGROUP",
  "DD",
  "DEL",
  "DL",
  "DT",
  "EM",
  "FIGCAPTION",
  "FIGURE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HR",
  "I",
  "INS",
  "KBD",
  "LI",
  "MARK",
  "MATH",
  "MENCLOSE",
  "MFENCED",
  "MFRAC",
  "MI",
  "MMULTISCRIPTS",
  "MN",
  "MO",
  "MOVER",
  "MPADDED",
  "MPHANTOM",
  "MROOT",
  "MROW",
  "MS",
  "SEMANTICS",
  "MSPACE",
  "MSQRT",
  "MSTYLE",
  "MSUB",
  "MSUBSUP",
  "MSUP",
  "MTABLE",
  "MTD",
  "MTEXT",
  "MTR",
  "MUNDER",
  "MUNDEROVER",
  "OL",
  "P",
  "PRE",
  "Q",
  "S",
  "SAMP",
  "SMALL",
  "STRONG",
  "SUB",
  "SUP",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TIME",
  "TR",
  "U",
  "UL",
  "VAR",
  "ANNOTATION",
]);
const SEMANTIC_ATTRIBUTES = new Map([
  ["COL", new Set(["span"])],
  ["COLGROUP", new Set(["span"])],
  ["LI", new Set(["value"])],
  ["OL", new Set(["reversed", "start", "type"])],
  ["TD", new Set(["colspan", "rowspan"])],
  ["TH", new Set(["colspan", "rowspan", "scope"])],
  ["TIME", new Set(["datetime"])],
]);
const OMITTED = `applet,audio,canvas,embed,iframe,object,script,style,svg,template,video,.katex-html,${TYPESET_PROSE_MATH_SELECTOR},[data-markdown-copy-ignore="true"],[data-rich-copy-ignore]`;

function rangeIsWithin(root: HTMLElement, range: Range): boolean {
  return (
    (range.startContainer === root || root.contains(range.startContainer)) &&
    (range.endContainer === root || root.contains(range.endContainer))
  );
}

/** Fixed-font lists are laid out as separate lines in the viewer. */
function groupListLines(fragment: DocumentFragment): void {
  type Level = { indent: number; list: HTMLElement; item: HTMLElement };
  let levels: Level[] = [];
  let nextLine: Node | null = null;
  for (const item of fragment.querySelectorAll<HTMLElement>(
    "li[data-copy-indent]",
  )) {
    const indent = Number(item.dataset.copyIndent);
    const tag = item.hasAttribute("value") ? "OL" : "UL";
    item.removeAttribute("data-copy-indent");
    if (item !== nextLine) levels = [];
    nextLine = item.nextSibling;
    if (
      nextLine?.nodeType === Node.TEXT_NODE &&
      /^[ \t]*\n?[ \t]*$/.test(nextLine.textContent ?? "")
    ) {
      nextLine = nextLine.nextSibling;
    }
    while (levels.length && levels[levels.length - 1]!.indent > indent)
      levels.pop();
    let level = levels[levels.length - 1];
    if (level?.indent === indent && level.list.tagName !== tag) {
      levels.pop();
      level = levels[levels.length - 1];
    }
    if (!level || level.indent !== indent) {
      const list = item.ownerDocument.createElement(tag.toLowerCase());
      if (tag === "OL") list.setAttribute("start", item.getAttribute("value")!);
      if (level) level.item.append(list);
      else item.before(list);
      level = { indent, list, item };
      levels.push(level);
    }
    level.list.append(item);
    level.item = item;
  }
}

function copyListStart(
  list: HTMLOListElement,
  first: Node | null | undefined,
  target: Element,
): void {
  // The browser will renumber a clipped list unless its first item's actual
  // ordinal survives. HTML permits both reversed lists and explicit li values.
  const items = Array.from(list.children).filter(
    (child) => child.tagName === "LI",
  );
  let number = list.hasAttribute("start")
    ? list.start
    : list.reversed
      ? items.length
      : 1;
  let selected = first;
  while (selected && selected.nodeName !== "LI")
    selected = selected.nextSibling;
  if (selected) {
    for (const item of items) {
      if (item.hasAttribute("value")) number = (item as HTMLLIElement).value;
      if (item === selected) break;
      number += list.reversed ? -1 : 1;
    }
  }
  if (number !== 1 || list.reversed || list.hasAttribute("start"))
    target.setAttribute("start", String(number));
}

const HEADING_SIZES = ["24pt", "18pt", "14pt", "12pt", "11pt", "10pt"];

function copyTypography(
  target: HTMLElement,
  own?: CSSStyleDeclaration,
  parent?: CSSStyleDeclaration,
  fixedHeading = false,
): void {
  const heading = /^H([1-6])$/.exec(target.tagName);
  if (heading) target.style.fontSize = HEADING_SIZES[Number(heading[1]) - 1]!;
  const bold = heading || target.tagName === "STRONG" || target.tagName === "B";
  const italic = target.tagName === "EM" || target.tagName === "I";
  const weight = fixedHeading ? "700" : own?.fontWeight || (bold ? "700" : "");
  if (
    (bold || weight !== (parent?.fontWeight || "400")) &&
    /^(normal|bold|bolder|lighter|\d+(?:\.\d+)?)$/.test(weight)
  ) {
    target.style.fontWeight = weight === "bold" ? "700" : weight;
  }
  const slant = own?.fontStyle || (italic ? "italic" : "");
  if (
    (italic || slant !== (parent?.fontStyle || "normal")) &&
    /^(normal|italic|oblique)$/.test(slant)
  )
    target.style.fontStyle = slant;
}

function copyListItemPosition(source: Element, target: Element): void {
  target.setAttribute(
    "data-copy-indent",
    source.getAttribute("data-copy-indent") ?? "0",
  );
  const number = source.getAttribute("data-copy-marker")?.match(/^\d+/)?.[0];
  if (number) target.setAttribute("value", number);
}

/**
 * Keep emphasis in importers that discard styles on generic spans. Null when
 * the span carries none, leaving `children` where they were.
 */
function emphasizeStyledSpan(
  html: HTMLElement,
  children: DocumentFragment,
): HTMLElement | null {
  if (html.tagName !== "SPAN" || !html.hasAttribute("style")) return null;
  const doc = html.ownerDocument;
  const bold =
    Number(html.style.fontWeight) >= 600 || html.style.fontWeight === "bolder";
  const italic = ["italic", "oblique"].includes(html.style.fontStyle);
  if (!bold && !italic) return null;
  const emphasis = doc.createElement(bold ? "strong" : "em");
  emphasis.style.cssText = html.style.cssText;
  if (bold && italic) {
    const inner = doc.createElement("em");
    inner.append(children);
    emphasis.append(inner);
  } else emphasis.append(children);
  return emphasis;
}

function cloneSelection(root: HTMLElement, range: Range): DocumentFragment {
  const doc = root.ownerDocument;
  // Only the two boundary paths need clipping. Descend directly into the
  // selected children, including when the range covers a large sibling list.
  const childAtBoundary = (node: Node) => {
    const path = new Map<Node, Node>();
    while (node !== root && node.parentNode) {
      path.set(node.parentNode, node);
      node = node.parentNode;
    }
    return path;
  };
  const starts = childAtBoundary(range.startContainer);
  const ends = childAtBoundary(range.endContainer);
  const styles = new Map<Element, CSSStyleDeclaration>();
  function font(element: Element | null) {
    if (!element) return undefined;
    if (!styles.has(element)) {
      const style =
        doc.defaultView?.getComputedStyle(element) ??
        (element as HTMLElement).style;
      if (style) styles.set(element, style);
    }
    return styles.get(element);
  }

  function wrap(source: Element, children: DocumentFragment): Node {
    const block = source.getAttribute("data-copy-block") ?? "";
    const tag = /^(h[1-6]|blockquote|li|hr)$/.test(block)
      ? block.toUpperCase()
      : source.tagName.toUpperCase();
    const semantic = SEMANTIC_ELEMENTS.has(tag);
    const target =
      source.namespaceURI === "http://www.w3.org/1998/Math/MathML" && semantic
        ? doc.createElementNS(source.namespaceURI, tag.toLowerCase())
        : doc.createElement(
            semantic ? tag.toLowerCase() : tag === "DIV" ? "div" : "span",
          );
    for (const name of SEMANTIC_ATTRIBUTES.get(tag) ?? []) {
      const value = source.getAttribute(name);
      if (value !== null) target.setAttribute(name, value);
    }
    if (
      tag === "OL" &&
      (starts.has(source) ||
        source === range.startContainer ||
        source.hasAttribute("reversed"))
    ) {
      const first =
        source === range.startContainer
          ? source.childNodes[range.startOffset]
          : starts.get(source);
      copyListStart(source as HTMLOListElement, first, target);
    }
    const href = source.getAttribute("href");
    if (tag === "A" && href && /^(https?:\/\/|mailto:)/i.test(href)) {
      target.setAttribute("href", href);
    }
    if (block === "li") copyListItemPosition(source, target);
    if (target.namespaceURI === "http://www.w3.org/1999/xhtml") {
      const html = target as HTMLElement;
      copyTypography(
        html,
        font(source),
        font(source === root ? null : source.parentElement),
        /^h[1-6]$/.test(block),
      );
      const emphasis = emphasizeStyledSpan(html, children);
      if (emphasis) return emphasis;
    }
    if (!semantic && tag !== "DIV" && !target.hasAttributes()) return children;
    if (tag !== "HR") target.append(children);
    return target;
  }

  function selected(node: Node): Node {
    if (node.nodeType === Node.TEXT_NODE) {
      return doc.createTextNode(
        (node.textContent ?? "").slice(
          node === range.startContainer ? range.startOffset : 0,
          node === range.endContainer ? range.endOffset : undefined,
        ),
      );
    }
    const children = doc.createDocumentFragment();
    if (node.nodeType !== Node.ELEMENT_NODE) return children;
    const element = node as Element;
    if (element.matches(OMITTED)) return children;
    const tex = getTexSource(element);
    if (tex !== null) {
      children.append(tex);
      return wrap(element, children);
    }
    const first =
      node === range.startContainer
        ? node.childNodes[range.startOffset]
        : (starts.get(node) ?? node.firstChild);
    const after =
      node === range.endContainer
        ? node.childNodes[range.endOffset]
        : ends.get(node)?.nextSibling;
    for (
      let child = first;
      child && child !== after;
      child = child.nextSibling
    ) {
      children.append(selected(child));
    }
    return wrap(element, children);
  }
  const fragment = doc.createDocumentFragment();
  fragment.append(selected(root));
  groupListLines(fragment);
  return fragment;
}

export interface SemanticHtmlClipboardPayload {
  html: string;
  text: string;
}

/** Build the payload a rendered-document select-all would produce. */
export function getSemanticHtmlClipboardPayloadFromHtml(
  html: string,
): SemanticHtmlClipboardPayload | null {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const range = parsed.createRange();
  range.selectNodeContents(parsed.body);
  return getSemanticHtmlClipboardPayload(parsed.body, [range]);
}

export function getSemanticHtmlClipboardPayload(
  root: HTMLElement,
  ranges: readonly Range[],
): SemanticHtmlClipboardPayload | null {
  const htmlParts: string[] = [];
  const textParts: string[] = [];

  for (const selectedRange of ranges) {
    const range = expandRangeOverFormulas(selectedRange);
    if (!rangeIsWithin(root, range)) {
      return null;
    }

    if (range.collapsed) continue;
    const fragment = cloneSelection(root, range);
    const container = root.ownerDocument.createElement("div");
    container.append(fragment);
    if (container.hasChildNodes()) {
      htmlParts.push(container.innerHTML);
      textParts.push(getVisibleSelectionText(container));
    }
  }

  if (htmlParts.length === 0) {
    return null;
  }

  return {
    html: `<!--StartFragment-->${htmlParts.join("<br><br>")}<!--EndFragment-->`,
    text: textParts.join("\n\n"),
  };
}

export function copySemanticHtmlSelectionToClipboard(
  event: ClipboardEvent,
  root: HTMLElement,
): boolean {
  if (event.defaultPrevented || !event.clipboardData) {
    return false;
  }

  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return false;
  }

  const ranges: Range[] = [];
  for (let index = 0; index < selection.rangeCount; index += 1) {
    ranges.push(selection.getRangeAt(index));
  }
  const payload = getSemanticHtmlClipboardPayload(root, ranges);
  if (!payload) {
    return false;
  }

  event.clipboardData.setData("text/html", payload.html);
  event.clipboardData.setData("text/plain", payload.text);
  event.preventDefault();
  return true;
}
