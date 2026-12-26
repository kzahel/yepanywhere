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
  while (!node.getAttribute("id") && node.parentElement) {
    if (path.length === maxDepth) return;
    path.unshift(
      Array.prototype.indexOf.call(node.parentElement.children, node),
    );
    node = node.parentElement;
  }
  const id = node.getAttribute("id") ?? "";
  if (id.length > 256) return;
  return { id, path, x: element.scrollLeft, y: element.scrollTop };
}

function resolvePanel(doc: Document, panel: Panel) {
  let node: Element | null = panel.id
    ? doc.getElementById(panel.id)
    : doc.documentElement;
  for (const index of panel.path) node = node?.children.item(index) ?? null;
  return node;
}

/** Listen as soon as the agent runs, even if slow assets delay iframe load. */
export function createFrameScrollTracker(doc: Document) {
  const view = doc.defaultView;
  if (!view) return;
  let panel: Panel | undefined;
  let send: ((position: FrameScroll) => void) | undefined;
  let timer: number | undefined;
  let cancelled = false;
  let settling = false;
  const publish = () => send?.({ x: view.scrollX, y: view.scrollY, panel });
  const capture = (event: Event) => {
    // Don't replace the desired offset with a temporarily clamped one.
    if (settling) return;
    const target = event.target;
    if (target !== doc.scrollingElement && target instanceof view.Element)
      panel = address(target);
    publish();
  };
  const inputs = ["wheel", "touchstart", "pointerdown", "keydown"];
  const cancel = () => {
    cancelled = true;
    settling = false;
    window.clearTimeout(timer);
    for (const type of inputs) doc.removeEventListener(type, cancel, true);
  };
  doc.addEventListener("scroll", capture, true);
  for (const type of inputs)
    doc.addEventListener(type, cancel, { capture: true, passive: true });

  const connect = (
    saved: FrameScroll | undefined,
    report: (position: FrameScroll) => void,
  ) => {
    send = report;
    if (!saved || cancelled) {
      cancel();
      publish();
      return;
    }
    panel = saved.panel;
    settling = true;
    const restore = () => {
      if (cancelled) return true;
      const options = ({ x, y }: Offset): ScrollToOptions => ({
        left: x,
        top: y,
        behavior: "instant",
      });
      view.scrollTo(options(saved));
      const el = saved.panel && resolvePanel(doc, saved.panel);
      if (saved.panel) el?.scrollTo(options(saved.panel));
      return (
        Math.abs(view.scrollY - saved.y) < 1 &&
        Math.abs(view.scrollX - saved.x) < 1 &&
        (!saved.panel ||
          (el &&
            Math.abs(el.scrollTop - saved.panel.y) < 1 &&
            Math.abs(el.scrollLeft - saved.panel.x) < 1))
      );
    };
    restore();
    void doc.fonts?.ready.then(restore);
    // A short settle check for deck JS, then bounded backoff only while
    // layout clamps the target. Scriptless frames cannot run their own timers.
    const check = (delay: number) => {
      timer = window.setTimeout(() => {
        if (!restore() && delay < 1000) check(delay * 2);
        else settling = false;
      }, delay);
    };
    check(130);
  };
  const stop = () => {
    cancel();
    doc.removeEventListener("scroll", capture, true);
  };
  return { connect, stop };
}

export function trackFrameScroll(
  doc: Document,
  saved: FrameScroll | undefined,
  report: (position: FrameScroll) => void,
) {
  const tracker = createFrameScrollTracker(doc);
  tracker?.connect(saved, report);
  return tracker?.stop ?? (() => {});
}
