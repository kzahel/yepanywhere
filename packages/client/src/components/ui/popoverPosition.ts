export type PopoverSide = "bottom" | "top" | "right" | "left";
export type PopoverAlign = "start" | "center" | "end";
export type PopoverPlacement =
  | PopoverSide
  | `${PopoverSide}-${"start" | "end"}`;

const VIEWPORT_MARGIN_PX = 8;

function splitPlacement(placement: PopoverPlacement): {
  side: PopoverSide;
  align: PopoverAlign;
} {
  const [side, align] = placement.split("-") as [
    PopoverSide,
    "start" | "end" | undefined,
  ];
  return { side, align: align ?? "center" };
}

const OPPOSITE: Record<PopoverSide, PopoverSide> = {
  bottom: "top",
  top: "bottom",
  right: "left",
  left: "right",
};

export interface PopoverRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

/** Fixed coordinates for a surface of `size` beside `anchor` in the viewport. */
export function computePopoverPosition({
  anchor,
  size,
  viewport,
  placement,
  offset,
}: {
  anchor: PopoverRect;
  size: { width: number; height: number };
  viewport: { width: number; height: number };
  placement: PopoverPlacement;
  offset: number;
}): { top: number; left: number; maxHeight: number; side: PopoverSide } {
  const margin = VIEWPORT_MARGIN_PX;
  const { side: preferred, align } = splitPlacement(placement);
  const room: Record<PopoverSide, number> = {
    bottom: viewport.height - anchor.bottom - offset - margin,
    top: anchor.top - offset - margin,
    right: viewport.width - anchor.right - offset - margin,
    left: anchor.left - offset - margin,
  };
  const vertical = preferred === "bottom" || preferred === "top";
  const needed = vertical ? size.height : size.width;
  const opposite = OPPOSITE[preferred];
  const side =
    room[preferred] < needed && room[opposite] > room[preferred]
      ? opposite
      : preferred;

  const clamp = (value: number, extent: number, limit: number) =>
    Math.max(margin, Math.min(value, limit - extent - margin));

  if (vertical) {
    const top =
      side === "bottom"
        ? anchor.bottom + offset
        : Math.max(margin, anchor.top - offset - size.height);
    const left =
      align === "start"
        ? anchor.left
        : align === "end"
          ? anchor.right - size.width
          : anchor.left + anchor.width / 2 - size.width / 2;
    return {
      side,
      top,
      left: clamp(left, size.width, viewport.width),
      maxHeight: Math.max(0, side === "bottom" ? room.bottom : room.top),
    };
  }
  const left =
    side === "right"
      ? anchor.right + offset
      : Math.max(margin, anchor.left - offset - size.width);
  const top =
    align === "start"
      ? anchor.top
      : align === "end"
        ? anchor.bottom - size.height
        : anchor.top + anchor.height / 2 - size.height / 2;
  return {
    side,
    top: clamp(top, size.height, viewport.height),
    left,
    maxHeight: Math.max(0, viewport.height - margin * 2),
  };
}
