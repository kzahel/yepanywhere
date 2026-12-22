import { type FocusEvent, useLayoutEffect, useRef } from "react";
import type { InboxItem } from "../api/inbox";
import type { InboxTreeSections } from "../lib/inboxHierarchy";

const ROW = "data-session-id";
const TOGGLE = "data-inbox-tree-toggle";
const CHILD = "data-inbox-tree-child";

interface FocusedControl {
  element: HTMLElement;
  kind: typeof ROW | typeof TOGGLE | typeof CHILD;
  sessionId: string;
}

function describeControl(element: HTMLElement): FocusedControl | null {
  for (const kind of [CHILD, TOGGLE, ROW] as const) {
    const sessionId = element.closest(`[${kind}]`)?.getAttribute(kind);
    if (sessionId) return { element, kind, sessionId };
  }
  return null;
}

function findBySession(container: Element, kind: string, sessionId: string) {
  return [...container.querySelectorAll<HTMLElement>(`[${kind}]`)].find(
    (element) => element.getAttribute(kind) === sessionId,
  );
}

/** The same control in the session's new row, or else the row's own link. */
function findInRow(
  container: Element,
  sessionId: string,
  previous?: HTMLElement,
): HTMLElement | null {
  const row = findBySession(container, ROW, sessionId);
  if (!row) return null;
  const label = previous?.getAttribute("aria-label");
  const same =
    label &&
    [...row.querySelectorAll<HTMLElement>(previous!.tagName)].find(
      (element) => element.getAttribute("aria-label") === label,
    );
  return same || row.querySelector("[data-session-list-item__link]");
}

/**
 * Keeps keyboard focus on a session's card when a live update rebuilds it in
 * another section, or folds it into its creator's tree. Without this, focus
 * drops to the page and shortcuts such as `r` and `u` lose their target.
 * Spread the handlers on, and attach the ref to, an element around the cards.
 */
export function useInboxFocusRetention<E extends HTMLElement>(
  sections: InboxTreeSections<InboxItem>,
) {
  const ref = useRef<E>(null);
  const focused = useRef<FocusedControl | null>(null);

  // Every commit: any of them may have removed the focused control.
  useLayoutEffect(() => {
    const previous = focused.current;
    const container = ref.current;
    if (!previous || !container || previous.element.isConnected) return;
    focused.current = null;
    // Something else took focus deliberately, such as a dialog.
    if (document.activeElement && document.activeElement !== document.body)
      return;
    const { element, kind, sessionId } = previous;
    const treeOf = () =>
      Object.values(sections)
        .flat()
        .find(({ children }) =>
          children.some(({ item }) => item.sessionId === sessionId),
        )?.root.sessionId;
    const replacement =
      (kind === ROW ? null : findBySession(container, kind, sessionId)) ??
      findInRow(container, sessionId, kind === ROW ? element : undefined) ??
      findBySession(container, CHILD, sessionId) ??
      findBySession(container, TOGGLE, treeOf() ?? "");
    // The update was not the user's, so it must not scroll the page either.
    replacement?.focus({ preventScroll: true });
  });

  return {
    ref,
    onFocus: (event: FocusEvent<E>) => {
      focused.current = describeControl(event.target as HTMLElement);
    },
    // React sends no blur for an element its own commit removes. The browser
    // window losing focus sends one but leaves the element active.
    onBlur: (event: FocusEvent<E>) => {
      if (document.activeElement !== event.target) focused.current = null;
    },
  };
}
