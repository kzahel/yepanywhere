export const FRAME_SCROLL = "yep-frame-scroll/1";

interface Offset {
  x: number;
  y: number;
}

interface Panel extends Offset {
  id: string;
  path: number[];
}

export interface FrameScroll extends Offset {
  panel?: Panel;
}

const maxDepth = 24;

function offset(value: unknown): Offset | undefined {
  if (!value || typeof value !== "object" || !("x" in value && "y" in value))
    return;
  const { x, y } = value;
  if (
    typeof x === "number" &&
    Number.isFinite(x) &&
    typeof y === "number" &&
    Number.isFinite(y)
  )
    return { x, y };
  return undefined;
}

/** Copy only bounded coordinates and a DOM address across the origin boundary. */
export function readFrameScroll(value: unknown): FrameScroll | undefined {
  const point = offset(value);
  if (!point || !value || typeof value !== "object") return;
  if (!("panel" in value) || value.panel === undefined) return point;
  const panel = value.panel;
  const pos = offset(panel);
  if (
    !pos ||
    !panel ||
    typeof panel !== "object" ||
    !("id" in panel && "path" in panel)
  )
    return;
  const { id, path } = panel;
  if (
    typeof id !== "string" ||
    id.length > 256 ||
    !Array.isArray(path) ||
    path.length > maxDepth ||
    !path.every((index) => Number.isSafeInteger(index) && index >= 0)
  )
    return;
  return { ...point, panel: { ...pos, id, path: [...path] } };
}

// Prefer an id. For an unnamed scroller, walk from its nearest named
// ancestor (or the document root), without accepting CSS selectors.
function address(element: Element): Panel | undefined {
  const path: number[] = [];
  let node = element;
  while (!node.id && node.parentElement) {
    if (path.length === maxDepth) return;
    path.unshift(
      Array.prototype.indexOf.call(node.parentElement.children, node),
    );
    node = node.parentElement;
  }
  if (node.id.length > 256) return;
  return { id: node.id, path, x: element.scrollLeft, y: element.scrollTop };
}

function resolvePanel(doc: Document, panel: Panel) {
  let node: Element | null = panel.id
    ? doc.getElementById(panel.id)
    : doc.documentElement;
  for (const index of panel.path) node = node?.children.item(index) ?? null;
  return node;
}

export function watchFrameInput(doc: Document, cancel: () => void) {
  const inputs = ["wheel", "touchstart", "pointerdown", "keydown"];
  for (const type of inputs)
    doc.addEventListener(type, cancel, { capture: true, passive: true });
  return () => {
    for (const type of inputs) doc.removeEventListener(type, cancel, true);
  };
}

/** One document lifetime. Keep the window and the last scrolled panel. */
export function trackFrameScroll(
  doc: Document,
  saved: FrameScroll | undefined,
  report: (position: FrameScroll) => void,
) {
  const view = doc.defaultView;
  if (!view) return () => {};
  let panel = saved?.panel;
  const capture = (event: Event) => {
    const target = event.target;
    if (target !== doc.scrollingElement && target instanceof view.Element)
      panel = address(target);
    report({ x: view.scrollX, y: view.scrollY, panel });
  };
  doc.addEventListener("scroll", capture, true);
  let unwatch: (() => void) | undefined;
  let timer: number | undefined;
  let cancelled = false;
  function cancel() {
    cancelled = true;
    view?.clearTimeout(timer);
    unwatch?.();
  }
  if (saved) {
    unwatch = watchFrameInput(doc, cancel);
    const restore = () => {
      if (cancelled) return;
      const options = ({ x, y }: Offset): ScrollToOptions => ({
        left: x,
        top: y,
        behavior: "instant",
      });
      view.scrollTo(options(saved));
      if (saved.panel)
        resolvePanel(doc, saved.panel)?.scrollTo(options(saved.panel));
    };
    restore();
    void doc.fonts?.ready.then(restore);
    timer = view.setTimeout(restore, 130);
  }
  return () => {
    cancel();
    doc.removeEventListener("scroll", capture, true);
  };
}
