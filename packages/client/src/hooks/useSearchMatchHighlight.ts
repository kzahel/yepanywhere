import { findTextRanges } from "@yep-anywhere/shared/find/documentFind";
import { useCallback, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import styles from "./useSearchMatchHighlight.module.css";

/**
 * The first match the reader can see drawn, rather than one in clipped text.
 * The finder itself passes over text that is not displayed.
 */
function findVisibleMatch(
  row: HTMLElement,
  query: string,
  caseSensitive: boolean,
): Range | null {
  if (typeof Range.prototype.getClientRects !== "function") return null;
  for (const { range } of findTextRanges(row, query, {
    caseMode: caseSensitive ? "sensitive" : "insensitive",
    exclude: "button,[aria-hidden=true]",
  })) {
    for (const rect of range.getClientRects()) {
      if (rect.width > 0 && rect.height > 0) return range;
    }
  }
  return null;
}

/**
 * Open what hides the match when the row shows none: search reads a row's
 * whole text, so it finds words the reader has folded away. Only this row
 * changes, and it stays open like one the reader opened. A
 * `data-reveals-text` control is one that swaps a cut text for the full one.
 */
function unfoldMatch(
  row: HTMLElement,
  query: string,
  caseSensitive: boolean,
): void {
  if (findVisibleMatch(row, query, caseSensitive)) return;
  const normalize = (text: string) => {
    const compact = text.replace(/\s+/g, " ").trim();
    return caseSensitive ? compact : compact.toLowerCase();
  };
  const needle = normalize(query);
  const hidesNeedle = (details: HTMLDetailsElement) =>
    [...details.children].some(
      (child) =>
        child.tagName !== "SUMMARY" &&
        normalize(child.textContent ?? "").includes(needle),
    );
  const openDetails = () => {
    let scope: HTMLElement | undefined = row;
    while (scope) {
      const folded: HTMLDetailsElement | undefined = [
        ...scope.querySelectorAll<HTMLDetailsElement>("details:not([open])"),
      ].find(hidesNeedle);
      if (folded) folded.open = true;
      scope = folded;
    }
  };
  openDetails();
  const cut = row.querySelectorAll<HTMLElement>("[data-reveals-text]");
  if (cut.length === 0 || findVisibleMatch(row, query, caseSensitive)) return;
  // Rendered now, so the caller can measure and centre the match.
  flushSync(() => {
    for (const control of cut) control.click();
  });
  openDetails();
}

export function useSearchMatchHighlight(inert: boolean) {
  const cleanupRef = useRef<(() => void) | null>(null);
  const renewHighlightRef = useRef<(() => void) | null>(null);
  const rowRef = useRef<HTMLElement | null>(null);
  const landedRef = useRef(false);
  // Bumped by every clear. A reveal captures it before its asynchronous
  // scroll settles, so a reveal begun before the reader dismissed the landing
  // (or before a new search started) cannot repaint a frame nobody will clear.
  const generationRef = useRef(0);
  const clearSearchMatchHighlight = useCallback(() => {
    generationRef.current += 1;
    landedRef.current = false;
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);
  const armLanded = useCallback(() => {
    const row = rowRef.current;
    if (!row) return;
    row.classList.add(styles.landed!);
  }, []);
  useEffect(() => {
    if (inert) clearSearchMatchHighlight();
    return clearSearchMatchHighlight;
  }, [inert, clearSearchMatchHighlight]);
  const highlightSearchMatch = useCallback(
    (
      initialRow: HTMLElement,
      scrollport: HTMLElement,
      query: string,
      caseSensitive: boolean,
    ) => {
      cleanupRef.current?.();
      let row = initialRow;
      const renderId = row.dataset.renderId;
      const generation = generationRef.current;
      row.classList.add(styles.target!);
      rowRef.current = row;
      row.dataset.searchMatch = "true";
      const supportsHighlight =
        typeof Highlight !== "undefined" &&
        typeof CSS !== "undefined" &&
        "highlights" in CSS;
      const paint = (scroll: boolean) => {
        const range = findVisibleMatch(row, query.trim(), caseSensitive);
        if (supportsHighlight) {
          CSS.highlights.delete("session-isearch");
          if (range)
            CSS.highlights.set("session-isearch", new Highlight(range));
        }
        if (scroll && range) {
          const rect = range.getBoundingClientRect();
          const port = scrollport.getBoundingClientRect();
          scrollport.scrollTop +=
            rect.top + rect.height / 2 - port.top - scrollport.clientHeight / 2;
        }
      };
      unfoldMatch(row, query.trim(), caseSensitive);
      paint(true);
      let idleTimer: ReturnType<typeof setTimeout>;
      let fadeTimer: ReturnType<typeof setTimeout> | undefined;
      const renewHighlight = () => {
        clearTimeout(idleTimer);
        clearTimeout(fadeTimer);
        row.classList.remove(styles.fading!);
        idleTimer = setTimeout(() => {
          row.classList.add(styles.fading!);
          fadeTimer = setTimeout(clearSearchMatchHighlight, 3000);
        }, 2000);
      };
      const events = [
        "pointerdown",
        "pointermove",
        "keydown",
        "wheel",
        "touchstart",
      ] as const;
      for (const type of events)
        window.addEventListener(type, renewHighlight, {
          capture: true,
          passive: true,
        });
      renewHighlight();
      renewHighlightRef.current = renewHighlight;
      let pendingFrame: number | null = null;
      const schedulePaint = () => {
        if (pendingFrame !== null) return;
        pendingFrame = requestAnimationFrame(() => {
          pendingFrame = null;
          if (generation !== generationRef.current) return;
          if (!row.isConnected) {
            const replacement =
              renderId &&
              [
                ...scrollport.querySelectorAll<HTMLElement>("[data-render-id]"),
              ].find(
                (candidate) =>
                  candidate.isConnected &&
                  candidate.dataset.renderId === renderId,
              );
            if (!replacement) return;
            const fading = row.classList.contains(styles.fading!);
            row.classList.remove(
              styles.target!,
              styles.landed!,
              styles.fading!,
            );
            delete row.dataset.searchMatch;
            row = replacement;
            rowRef.current = row;
            observeContent();
            row.classList.add(styles.target!);
            row.dataset.searchMatch = "true";
            if (fading) row.classList.add(styles.fading!);
            if (landedRef.current) armLanded();
            unfoldMatch(row, query.trim(), caseSensitive);
          }
          paint(false);
        });
      };
      const observer = new MutationObserver(schedulePaint);
      const observeContent = () => {
        observer.disconnect();
        observer.observe(row, {
          childList: true,
          characterData: true,
          subtree: true,
        });
      };
      observeContent();
      // A timeline regroup can replace the element while retaining its turn
      // identity. Watch structural changes separately so unrelated streaming
      // text does not produce records for this highlight's content observer.
      const remountObserver = new MutationObserver(() => {
        if (!row.isConnected) schedulePaint();
      });
      remountObserver.observe(scrollport, {
        childList: true,
        subtree: true,
      });
      cleanupRef.current = () => {
        renewHighlightRef.current = null;
        clearTimeout(idleTimer);
        clearTimeout(fadeTimer);
        for (const type of events)
          window.removeEventListener(type, renewHighlight, { capture: true });
        observer.disconnect();
        remountObserver.disconnect();
        if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
        row.classList.remove(styles.target!, styles.landed!, styles.fading!);
        if (rowRef.current === row) rowRef.current = null;
        delete row.dataset.searchMatch;
        if (supportsHighlight) CSS.highlights.delete("session-isearch");
      };
      if (landedRef.current) armLanded();
    },
    [armLanded, clearSearchMatchHighlight],
  );
  /** Bind a highlight to the current generation; a later clear voids it. */
  const beginSearchMatchReveal = useCallback(() => {
    const generation = generationRef.current;
    return (
      row: HTMLElement,
      scrollport: HTMLElement,
      query: string,
      caseSensitive: boolean,
    ) => {
      if (generationRef.current !== generation) return;
      highlightSearchMatch(row, scrollport, query, caseSensitive);
    };
  }, [highlightSearchMatch]);
  const markSearchMatchLanded = useCallback(() => {
    landedRef.current = true;
    armLanded();
    renewHighlightRef.current?.();
  }, [armLanded]);
  return {
    beginSearchMatchReveal,
    clearSearchMatchHighlight,
    markSearchMatchLanded,
  };
}
