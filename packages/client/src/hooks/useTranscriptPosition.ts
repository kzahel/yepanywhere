import { useCallback, useEffect, useMemo, useRef } from "react";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { getEarliestMessageTimestampMs } from "../lib/messageAge";
import {
  createTranscriptPositionStore,
  type TranscriptPositionStore,
} from "../lib/transcriptPositionStore";

export type TranscriptPosition = ReturnType<typeof useTranscriptPosition>;

/**
 * The transcript time shown beside the composer. A hovered turn marker wins
 * over a hovered row, which wins over the settled scroll position. The three
 * sources are refs and the result goes to an external store, so moving any of
 * them never renders the transcript.
 */
export function useTranscriptPosition({
  transcriptPositionStore,
  onTranscriptPositionTimestampChange,
}: {
  transcriptPositionStore?: TranscriptPositionStore;
  onTranscriptPositionTimestampChange?: (timestampMs: number | null) => void;
}) {
  const internalTranscriptPositionStore = useMemo(
    createTranscriptPositionStore,
    [],
  );
  const effectiveTranscriptPositionStore =
    transcriptPositionStore ?? internalTranscriptPositionStore;
  const hoveredMarkerTimestampMsRef = useRef<number | null>(null);
  const hoveredRowTimestampMsRef = useRef<number | null>(null);
  const scrollPositionTimestampMsRef = useRef<number | null>(null);
  const publishTranscriptPosition = useCallback(() => {
    effectiveTranscriptPositionStore.publish(
      hoveredMarkerTimestampMsRef.current ??
        hoveredRowTimestampMsRef.current ??
        scrollPositionTimestampMsRef.current,
    );
  }, [effectiveTranscriptPositionStore]);
  useEffect(
    () => () => {
      if (
        effectiveTranscriptPositionStore === internalTranscriptPositionStore
      ) {
        internalTranscriptPositionStore.dispose();
      } else {
        effectiveTranscriptPositionStore.publish(null);
      }
    },
    [effectiveTranscriptPositionStore, internalTranscriptPositionStore],
  );
  useEffect(() => {
    if (!onTranscriptPositionTimestampChange) return;
    onTranscriptPositionTimestampChange(
      effectiveTranscriptPositionStore.getSnapshot(),
    );
    const unsubscribe = effectiveTranscriptPositionStore.subscribe(() => {
      onTranscriptPositionTimestampChange(
        effectiveTranscriptPositionStore.getSnapshot(),
      );
    });
    return () => {
      unsubscribe();
      onTranscriptPositionTimestampChange(null);
    };
  }, [effectiveTranscriptPositionStore, onTranscriptPositionTimestampChange]);
  return {
    hoveredMarkerTimestampMsRef,
    hoveredRowTimestampMsRef,
    publishTranscriptPosition,
    scrollPositionTimestampMsRef,
  };
}

export function useTranscriptPositionHover({
  displayRenderItems,
  position,
}: {
  displayRenderItems: readonly RenderItem[];
  position: TranscriptPosition;
}) {
  const {
    hoveredMarkerTimestampMsRef,
    hoveredRowTimestampMsRef,
    publishTranscriptPosition,
  } = position;
  // Row-start times for the transcript hover override: hovering a row (or a
  // turn-rail marker, which wins) retargets the composer "at N ago" from the
  // scroll position to that specific turn's start time — a tool row's start
  // is its command start. Mouse over the composer or dead space resolves no
  // row, restoring the scroll-position status quo.
  const rowStartTimestampsById = useMemo(() => {
    const byId = new Map<string, number>();
    for (const item of displayRenderItems) {
      const timestampMs = getEarliestMessageTimestampMs(item.sourceMessages);
      if (timestampMs !== null) {
        byId.set(item.id, timestampMs);
      }
    }
    return byId;
  }, [displayRenderItems]);

  const handleTranscriptPointerOver = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType && event.pointerType !== "mouse") {
        return;
      }
      // Projected child rows (explored-group entries, asides) carry render
      // ids absent from the items map; walk out to the owning item row.
      let row =
        (event.target as Element | null)?.closest?.("[data-render-id]") ?? null;
      let timestampMs: number | null = null;
      while (row) {
        const id = (row as HTMLElement).dataset.renderId;
        const mapped = id ? rowStartTimestampsById.get(id) : undefined;
        if (mapped !== undefined) {
          timestampMs = mapped;
          break;
        }
        row = row.parentElement?.closest?.("[data-render-id]") ?? null;
      }
      hoveredRowTimestampMsRef.current = timestampMs;
      publishTranscriptPosition();
    },
    [
      publishTranscriptPosition,
      rowStartTimestampsById,
      hoveredRowTimestampMsRef,
    ],
  );

  const handleTranscriptPointerLeave = useCallback(() => {
    hoveredRowTimestampMsRef.current = null;
    publishTranscriptPosition();
  }, [publishTranscriptPosition, hoveredRowTimestampMsRef]);
  const handlePreviewTimestampChange = useCallback(
    (timestampMs: number | null) => {
      hoveredMarkerTimestampMsRef.current = timestampMs;
      publishTranscriptPosition();
    },
    [publishTranscriptPosition, hoveredMarkerTimestampMsRef],
  );
  return {
    handlePreviewTimestampChange,
    handleTranscriptPointerLeave,
    handleTranscriptPointerOver,
  };
}
