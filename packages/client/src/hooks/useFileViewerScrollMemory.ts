import { type RefObject, useEffect, useRef } from "react";

export interface FileViewerScrollMemory {
  /** Offset to restore once content renders, in place of the line target. */
  initialTop?: number;
  save(top: number): void;
}

const READER_INPUTS = ["wheel", "touchstart", "pointerdown", "keydown"];

/**
 * Returns a reloaded viewer to the reader's offset, then records later ones.
 *
 * The offset can be out of reach when content first renders: the toolbar may
 * still wrap onto another row and shorten the body. The restore therefore
 * repeats as the layout changes, until it lands or the reader does something.
 * The returned ref holds the offset while that is pending.
 */
export function useFileViewerScrollMemory(
  scrollMemory: FileViewerScrollMemory | undefined,
  body: HTMLElement | null,
  contentKey: unknown,
): RefObject<number | undefined> {
  const pendingTop = useRef(scrollMemory?.initialTop);
  const contentReady = Boolean(contentKey);

  useEffect(() => {
    const top = pendingTop.current;
    if (top === undefined || !contentReady || !body) return;
    const stop = () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      for (const type of READER_INPUTS)
        window.removeEventListener(type, finish, true);
    };
    const finish = () => {
      pendingTop.current = undefined;
      stop();
    };
    const restore = () => {
      body.scrollTop = top;
      // Scroll offsets round to device pixels.
      if (body.scrollTop >= top - 1) finish();
    };
    const observer = new ResizeObserver(restore);
    const frame = requestAnimationFrame(() => {
      restore();
      if (pendingTop.current === undefined) return;
      observer.observe(body);
      for (const child of body.children) observer.observe(child);
    });
    for (const type of READER_INPUTS)
      window.addEventListener(type, finish, { capture: true, passive: true });
    return stop;
  }, [body, contentKey, contentReady]);

  useEffect(() => {
    if (!scrollMemory || !body) return;
    let frame = 0;
    const onScroll = () => {
      if (frame || pendingTop.current !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        scrollMemory.save(body.scrollTop);
      });
    };
    body.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      body.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
    };
  }, [scrollMemory, body]);

  return pendingTop;
}
