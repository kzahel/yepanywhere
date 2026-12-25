import { useLayoutEffect, useRef, useState } from "react";
import { fileViewerWindowControlsFit } from "../components/fileViewerHeaderLayout";

/** Measures a file viewer's header to place its window controls. */
export function useFileHeaderWindowPlacement() {
  // A state-backed ref: the header mounts only after loading, so a one-shot
  // effect over a plain ref would find nothing and never measure it.
  const [fileHeaderElement, setFileHeaderElement] =
    useState<HTMLDivElement | null>(null);
  const fileHeaderContextRef = useRef<HTMLDivElement>(null);
  const fileHeaderProvenanceRef = useRef<HTMLDivElement>(null);
  const fileHeaderPathMeasureRef = useRef<HTMLSpanElement>(null);
  // Also state-backed: the window controls remount when they move between
  // the filename row and the top row, and the observer must follow them.
  const [fileHeaderWindowElement, setFileHeaderWindowElement] =
    useState<HTMLDivElement | null>(null);
  const [windowActionsOnTop, setWindowActionsOnTop] = useState(false);
  useLayoutEffect(() => {
    const header = fileHeaderElement;
    const context = fileHeaderContextRef.current;
    const provenance = fileHeaderProvenanceRef.current;
    const filename = fileHeaderPathMeasureRef.current;
    const windows = fileHeaderWindowElement;
    if (!header || !context || !provenance || !filename || !windows) return;

    const measure = () => {
      const headerStyle = getComputedStyle(header);
      const horizontalPadding =
        Number.parseFloat(headerStyle.paddingLeft) +
        Number.parseFloat(headerStyle.paddingRight);
      const next = fileViewerWindowControlsFit({
        availableWidth: header.clientWidth - horizontalPadding,
        contextWidth: context.getBoundingClientRect().width,
        headerGap:
          Number.parseFloat(
            getComputedStyle(context.parentElement!).columnGap,
          ) || 0,
        filenameWidth: filename.getBoundingClientRect().width,
        provenanceWidth: provenance.scrollWidth,
        windowWidth: windows.getBoundingClientRect().width,
      });
      setWindowActionsOnTop((current) => (current === next ? current : next));
    };

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measure);
    for (const element of [header, context, provenance, filename, windows]) {
      resizeObserver?.observe(element);
    }
    measure();

    return () => {
      resizeObserver?.disconnect();
    };
  }, [fileHeaderElement, fileHeaderWindowElement]);
  return {
    setFileHeaderElement,
    fileHeaderContextRef,
    fileHeaderProvenanceRef,
    fileHeaderPathMeasureRef,
    setFileHeaderWindowElement,
    windowActionsOnTop,
  };
}
