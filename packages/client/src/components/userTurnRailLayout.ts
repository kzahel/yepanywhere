import { indexRenderRowsById } from "../lib/scrollAnchors";

/**
 * Where the scrollbar turn rail, its thumb and its turn markers sit for the
 * transcript's current scroll geometry (topics/turn-rail-marker-layout.md).
 */

export interface UserTurnNavAnchor {
  id: string;
  preview: string;
  searchText?: string;
  targetId?: string;
  timestampMs?: number | null;
}

export interface UserTurnMarker extends UserTurnNavAnchor {
  topPct: number;
  scrollTopPx: number;
  /** Rendered fraction of the track for the dash/dot/hit-target (equals topPct
   *  when spread is off; de-clustered when MARKER_SPREAD_PX > 0). */
  renderTopPct: number;
  /** Hit/hover target height in px, sized to the gap to neighbors. */
  hitPx: number;
}

export interface UserTurnNavLayout {
  top: number;
  right: number;
  height: number;
  thumbTopPct: number;
  thumbHeightPct: number;
  activeId: string;
  markers: UserTurnMarker[];
  previewMaxWidthPx: number;
  signature: string;
}

export const MIN_NAV_ANCHORS = 2;
const NAV_VERTICAL_INSET_PX = 8;
// Per-marker hit/hover target height is sized to the gap to its neighbors (so
// targets tile without overlap and don't activate blank space), clamped to this
// range. Dashes stay at their true positions (option B). See
// topics/turn-rail-marker-layout.md.
const MARKER_HIT_MIN_PX = 6;
const MARKER_HIT_MAX_PX = 18;
// De-cluster spread (option A): dense markers are pushed apart to at least this
// px gap via L2-optimal min-gap placement. NOTE this is in direct tension with
// conveying "work between turns": PAVA equalizes the spacing of any run denser
// than the gap, erasing the density signal there, so a long session pooled at a
// large gap looks almost evenly spaced. The knob trades density-signal (low)
// for separation (high). 3px ~= the dash height: only nudges near-coincident
// marks apart, leaving every larger gap (and its work signal) intact. 0 =
// fully accurate. Sparse markers always keep true positions; in extremely long
// sessions N*gap can exceed the rail and markers pile up at the bottom.
// Internal tuning constant, not a user setting.
const MARKER_SPREAD_PX = 3;

export function getScrollContainer(
  messageList: HTMLDivElement | null,
): HTMLElement | null {
  return messageList?.parentElement ?? null;
}

/**
 * Optimal min-gap placement: given desired positions `xs` (ascending) and a
 * minimum gap, return positions with `out[i+1] - out[i] >= gap` minimizing the
 * sum of squared displacement from `xs`. Substituting `w_i = y_i - i*gap` turns
 * the gap constraint into "w non-decreasing", so this is isotonic regression
 * via pool-adjacent-violators (O(n)). Far-apart clusters keep their true
 * positions; only dense ones spread (to exactly `gap`, centered on their
 * centroid), so spreading one cluster never shoves it into the next. See
 * topics/turn-rail-marker-layout.md.
 */
function spreadMinGap(xs: number[], gap: number): number[] {
  const n = xs.length;
  if (gap <= 0 || n === 0) return xs.slice();
  const blocks: { sum: number; count: number }[] = [];
  for (let i = 0; i < n; i++) {
    let sum = (xs[i] ?? 0) - i * gap; // shift into isotonic space
    let count = 1;
    let prev = blocks[blocks.length - 1];
    while (prev && prev.sum / prev.count > sum / count) {
      blocks.pop();
      sum += prev.sum;
      count += prev.count;
      prev = blocks[blocks.length - 1];
    }
    blocks.push({ sum, count });
  }
  const out = Array.from({ length: n }, () => 0);
  let idx = 0;
  for (const block of blocks) {
    const mean = block.sum / block.count;
    for (let k = 0; k < block.count; k++) {
      out[idx] = mean + idx * gap; // shift back out
      idx++;
    }
  }
  return out;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

// Small tolerance so a turn flush against the viewport top isn't treated as
// scrolled-off due to sub-pixel rounding.
const ACTIVE_TOP_TOLERANCE_PX = 2;

/**
 * The active (long) marker is the first user turn whose row top has reached the
 * viewport top — i.e. the topmost *fully visible* user turn. A user turn whose
 * row has scrolled off the top (you are now reading its trailing system output)
 * is skipped, so the long-dash tracks the visible turn, not the one whose output
 * fills the viewport. Recomputed on every scroll (real scrollbar and click-jump
 * alike go through updateScrollPosition), so the same rule governs both. Falls
 * back to the last marker when scrolled past all of them.
 */
function findActiveId(markers: UserTurnMarker[], scrollTop: number): string {
  if (markers.length === 0) return "";
  // Markers are sorted top→bottom by scrollTopPx (cached at layout time), so
  // lower-bound by binary search instead of scanning — O(log n) per scroll.
  const threshold = scrollTop - ACTIVE_TOP_TOLERANCE_PX;
  let lo = 0;
  let hi = markers.length; // first index with scrollTopPx >= threshold, in [lo,hi)
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((markers[mid]?.scrollTopPx ?? 0) >= threshold) hi = mid;
    else lo = mid + 1;
  }
  // lo is the first fully-visible turn; if scrolled past all, use the last.
  return (markers[lo] ?? markers[markers.length - 1])?.id ?? "";
}

function buildSignature(layout: Omit<UserTurnNavLayout, "signature">): string {
  const markerSignature = layout.markers
    .map(
      (marker) =>
        `${marker.id}:${marker.targetId ?? marker.id}:${Math.round(
          marker.topPct * 100,
        )}:${marker.timestampMs ?? ""}`,
    )
    .join("|");
  return [
    Math.round(layout.top),
    Math.round(layout.right),
    Math.round(layout.height),
    Math.round(layout.thumbTopPct * 100),
    Math.round(layout.thumbHeightPct * 100),
    layout.activeId,
    Math.round(layout.previewMaxWidthPx),
    markerSignature,
  ].join(":");
}

export function measureLayout(
  anchors: UserTurnNavAnchor[],
  messageList: HTMLDivElement | null,
  minAnchors = MIN_NAV_ANCHORS,
  getRenderIdTop?: (id: string) => number | null,
): UserTurnNavLayout | null {
  if (anchors.length < minAnchors || !messageList) {
    return null;
  }

  const scrollContainer = getScrollContainer(messageList);
  if (!scrollContainer) {
    return null;
  }

  const scrollRect = scrollContainer.getBoundingClientRect();
  if (scrollRect.width <= 0 || scrollRect.height <= 0) {
    return null;
  }

  const scrollHeight = Math.max(scrollContainer.scrollHeight, 1);
  const clientHeight = Math.max(scrollContainer.clientHeight, 1);
  const markers: UserTurnMarker[] = [];
  const rowsById = indexRenderRowsById(messageList);

  for (const anchor of anchors) {
    const targetId = anchor.targetId ?? anchor.id;
    const row = rowsById.get(targetId);
    const virtualTop = row ? null : getRenderIdTop?.(targetId);
    if (!row && (virtualTop === null || virtualTop === undefined)) {
      continue;
    }
    const rowRect = row?.getBoundingClientRect();
    const scrollTopPx = rowRect
      ? scrollContainer.scrollTop + rowRect.top - scrollRect.top
      : (virtualTop ?? 0);
    const topPct = clamp(scrollTopPx / scrollHeight, 0, 1);
    markers.push({
      ...anchor,
      scrollTopPx,
      topPct,
      renderTopPct: topPct, // filled in below once track height is known
      hitPx: MARKER_HIT_MAX_PX,
    });
  }

  if (markers.length < minAnchors) {
    return null;
  }

  const top = scrollRect.top + NAV_VERTICAL_INSET_PX;
  const height = Math.max(scrollRect.height - NAV_VERTICAL_INSET_PX * 2, 1);

  // Render geometry (option B + optional spread A): place each marker, then size
  // its hit/hover target to the gap to its neighbors so targets tile without
  // overlap and don't activate blank space. MARKER_SPREAD_PX > 0 de-clusters
  // dense markers first (dashes spread to match their targets). True positions
  // are preserved when spread is 0. See topics/turn-rail-marker-layout.md.
  const rawPx = markers.map((marker) => marker.topPct * height);
  const renderPx =
    MARKER_SPREAD_PX > 0 ? spreadMinGap(rawPx, MARKER_SPREAD_PX) : rawPx;
  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i];
    if (!marker) continue;
    const pos = renderPx[i] ?? marker.topPct * height;
    marker.renderTopPct = clamp(pos / height, 0, 1);
    const gapAbove =
      i > 0 ? pos - (renderPx[i - 1] ?? pos) : Number.POSITIVE_INFINITY;
    const gapBelow =
      i < markers.length - 1
        ? (renderPx[i + 1] ?? pos) - pos
        : Number.POSITIVE_INFINITY;
    marker.hitPx = clamp(
      Math.min(gapAbove, gapBelow),
      MARKER_HIT_MIN_PX,
      MARKER_HIT_MAX_PX,
    );
  }
  const right =
    window.innerWidth -
    scrollRect.right +
    (scrollContainer.offsetWidth - scrollContainer.clientWidth);
  const previewMaxWidthPx = clamp(window.innerWidth - right - 42, 160, 620);
  const layoutWithoutSignature = {
    top,
    right,
    height,
    thumbTopPct: clamp(scrollContainer.scrollTop / scrollHeight, 0, 1),
    thumbHeightPct: clamp(clientHeight / scrollHeight, 0.04, 1),
    activeId: findActiveId(markers, scrollContainer.scrollTop),
    markers,
    previewMaxWidthPx,
  };
  return {
    ...layoutWithoutSignature,
    signature: buildSignature(layoutWithoutSignature),
  };
}

export function updateScrollPosition(
  layout: UserTurnNavLayout,
  scrollContainer: HTMLElement,
): UserTurnNavLayout {
  const scrollHeight = Math.max(scrollContainer.scrollHeight, 1);
  const clientHeight = Math.max(scrollContainer.clientHeight, 1);
  const nextLayout = {
    ...layout,
    thumbTopPct: clamp(scrollContainer.scrollTop / scrollHeight, 0, 1),
    thumbHeightPct: clamp(clientHeight / scrollHeight, 0.04, 1),
    activeId: findActiveId(layout.markers, scrollContainer.scrollTop),
  };
  return {
    ...nextLayout,
    signature: buildSignature(nextLayout),
  };
}
