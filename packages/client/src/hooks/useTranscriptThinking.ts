import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import {
  countThinkingItems,
  getLatestThinkingItemId,
  getThinkingItemIds,
  getThinkingTextLengths,
  hasVisibleThinkingTextDelta,
  providerExpandsHistoricalThinking,
  reconcileAutoExpandedThinkingItemIds,
} from "../lib/sessionDetail/thinking";
import {
  loadSessionThinkingLatestOnly,
  loadSessionThinkingVisible,
} from "../lib/sessionThinkingPreference";
import { getShowThinkingSetting } from "./useModelSettings";
import type { TranscriptFollow } from "./useTranscriptFollow";

export type TranscriptThinking = ReturnType<typeof useTranscriptThinking>;

/**
 * Whether thinking rows are shown, and which of them are expanded
 * (topics/thinking-expand-latest-only.md).
 */
export function useTranscriptThinking(renderItems: readonly RenderItem[]) {
  const [thinkingItemsVisible, setThinkingItemsVisible] = useState(() => {
    // "Show thinking" preference seeds the render gate's default; "default"
    // falls back to the live eye-toggle value. The eye icon still overrides
    // within a view.
    const showThinking = getShowThinkingSetting();
    if (showThinking === "on") return true;
    if (showThinking === "off") return false;
    return loadSessionThinkingVisible();
  });
  const [thinkingExpansionOverrides, setThinkingExpansionOverrides] = useState<
    Record<string, boolean>
  >({});
  const [thinkingLatestOnly, setThinkingLatestOnly] = useState(
    loadSessionThinkingLatestOnly,
  );
  const [autoExpandedThinkingItemIds, setAutoExpandedThinkingItemIds] =
    useState<ReadonlySet<string>>(() => new Set());
  const thinkingItemCount = useMemo(
    () => countThinkingItems(renderItems),
    [renderItems],
  );
  const hasThinkingItems = thinkingItemCount > 0;
  const isThinkingItemAutoExpanded = useCallback(
    (itemId: string) => autoExpandedThinkingItemIds.has(itemId),
    [autoExpandedThinkingItemIds],
  );
  // Most-recent thinking item; only meaningful in latest-only mode, where its
  // auto-openness is recomputed each render rather than stored, so the prior
  // block collapses with no mutation as soon as a newer one arrives.
  const lastThinkingItemId = useMemo(
    () => getLatestThinkingItemId(renderItems),
    [renderItems],
  );
  // Single source of truth for "is this thinking block expanded": an explicit
  // user toggle (tri-state: open / collapsed / absent) always wins; otherwise
  // the active auto policy decides. A manual expand is a permanent pin — the
  // override is never cleared — so it never auto-hides. See
  // topics/thinking-expand-latest-only.md.
  const resolveThinkingItemExpanded = useCallback(
    (itemId: string) => {
      const override = thinkingExpansionOverrides[itemId];
      if (override !== undefined) return override;
      return thinkingLatestOnly
        ? itemId === lastThinkingItemId
        : isThinkingItemAutoExpanded(itemId);
    },
    [
      isThinkingItemAutoExpanded,
      lastThinkingItemId,
      thinkingExpansionOverrides,
      thinkingLatestOnly,
    ],
  );

  return {
    hasThinkingItems,
    resolveThinkingItemExpanded,
    setAutoExpandedThinkingItemIds,
    setThinkingExpansionOverrides,
    setThinkingItemsVisible,
    setThinkingLatestOnly,
    thinkingItemsVisible,
    thinkingLatestOnly,
  };
}

/**
 * Watches thinking rows as they arrive: visible thinking growth stops a follow
 * that did not opt into it, and new rows join the automatically expanded set.
 */
export function useThinkingArrival({
  containerRef,
  follow,
  provider,
  renderItems,
  thinking,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  follow: TranscriptFollow;
  provider?: string;
  renderItems: readonly RenderItem[];
  thinking: TranscriptThinking;
}) {
  const { stopFollowingForUserScroll, thinkingDeltaFollowAllowedRef } = follow;
  const {
    resolveThinkingItemExpanded,
    setAutoExpandedThinkingItemIds,
    thinkingItemsVisible,
  } = thinking;
  const previousThinkingTextLengthsRef = useRef<Map<string, number> | null>(
    null,
  );
  const observedThinkingItemIdsRef = useRef<ReadonlySet<string> | null>(null);
  const autoExpandedHistoricalThinkingProviderRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const previousThinkingTextLengths = previousThinkingTextLengthsRef.current;
    const nextThinkingTextLengths = getThinkingTextLengths(renderItems);
    const visibleThinkingDelta = hasVisibleThinkingTextDelta({
      isThinkingItemExpanded: resolveThinkingItemExpanded,
      nextTextLengths: nextThinkingTextLengths,
      previousTextLengths: previousThinkingTextLengths,
      thinkingItemsVisible,
    });

    previousThinkingTextLengthsRef.current = nextThinkingTextLengths;

    if (visibleThinkingDelta && !thinkingDeltaFollowAllowedRef.current) {
      stopFollowingForUserScroll(containerRef.current?.parentElement);
    }
  }, [
    renderItems,
    resolveThinkingItemExpanded,
    stopFollowingForUserScroll,
    thinkingItemsVisible,
    thinkingDeltaFollowAllowedRef,
    containerRef,
  ]);
  useLayoutEffect(() => {
    const previouslyObservedThinkingIds = observedThinkingItemIdsRef.current;
    const existingThinkingIds = getThinkingItemIds(renderItems);
    observedThinkingItemIdsRef.current = existingThinkingIds;
    const seedHistoricalThinking =
      existingThinkingIds.size > 0 &&
      providerExpandsHistoricalThinking(provider) &&
      autoExpandedHistoricalThinkingProviderRef.current !== provider;
    if (seedHistoricalThinking) {
      autoExpandedHistoricalThinkingProviderRef.current = provider ?? null;
    }

    setAutoExpandedThinkingItemIds((previous) => {
      return reconcileAutoExpandedThinkingItemIds({
        currentThinkingIds: existingThinkingIds,
        previouslyObservedThinkingIds,
        previousExpandedIds: previous,
        seedHistoricalThinking,
      });
    });
  }, [provider, renderItems, setAutoExpandedThinkingItemIds]);
}

export function useThinkingItemToggles({
  resolveThinkingItemExpanded,
  setThinkingExpansionOverrides,
}: TranscriptThinking) {
  const getThinkingItemExpanded = useCallback(
    (item: RenderItem) =>
      item.type === "thinking" && resolveThinkingItemExpanded(item.id),
    [resolveThinkingItemExpanded],
  );

  const toggleThinkingItemExpanded = useCallback(
    (item: RenderItem) => {
      if (item.type !== "thinking") {
        return;
      }
      // Absolute write against the currently-resolved state, never cleared:
      // toggling open from the auto state pins it open permanently.
      const next = !resolveThinkingItemExpanded(item.id);
      setThinkingExpansionOverrides((previous) => ({
        ...previous,
        [item.id]: next,
      }));
    },
    [resolveThinkingItemExpanded, setThinkingExpansionOverrides],
  );

  const noopToggleThinkingExpanded = useCallback(() => {}, []);

  return {
    getThinkingItemExpanded,
    noopToggleThinkingExpanded,
    toggleThinkingItemExpanded,
  };
}
