import { useEffect, useRef, useState } from "react";

interface SidebarResizeDragOptions {
  isDesktop: boolean;
  isCollapsed: boolean;
  sidebarWidth: number | undefined;
  onResizeStart: (() => void) | undefined;
  onResize: ((width: number) => void) | undefined;
  onResizeEnd: (() => void) | undefined;
}

/** Dragging the desktop sidebar's right edge to a new width. */
export function useSidebarResizeDrag({
  isDesktop,
  isCollapsed,
  sidebarWidth,
  onResizeStart,
  onResize,
  onResizeEnd,
}: SidebarResizeDragOptions) {
  const [isResizing, setIsResizing] = useState(false);
  const resizeStartX = useRef<number | null>(null);
  const resizeStartWidth = useRef<number | null>(null);

  const handleResizeMouseDown = (e: React.MouseEvent) => {
    if (!isDesktop || isCollapsed || !sidebarWidth) return;
    e.preventDefault();
    resizeStartX.current = e.clientX;
    resizeStartWidth.current = sidebarWidth;
    setIsResizing(true);
    onResizeStart?.();
  };

  useEffect(() => {
    if (!isResizing) return;

    const handleMouseMove = (e: MouseEvent) => {
      if (resizeStartX.current === null || resizeStartWidth.current === null)
        return;
      const diff = e.clientX - resizeStartX.current;
      const newWidth = resizeStartWidth.current + diff;
      onResize?.(newWidth);
    };

    const handleMouseUp = () => {
      resizeStartX.current = null;
      resizeStartWidth.current = null;
      setIsResizing(false);
      onResizeEnd?.();
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, [isResizing, onResize, onResizeEnd]);

  return { isResizing, handleResizeMouseDown };
}
