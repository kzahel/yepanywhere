import { useEffect, useRef } from "react";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import type { RememberedDisclosureStateRegistry } from "../contexts/RememberedDisclosureStateContext";

/** Forgets disclosure state for rows a trim or replacement removed. */
export function useDisclosureOwnerPruning({
  activeWindowTrimRevision,
  rememberedDisclosureStateRegistry,
  renderItems,
}: {
  activeWindowTrimRevision: number;
  rememberedDisclosureStateRegistry: RememberedDisclosureStateRegistry;
  renderItems: readonly RenderItem[];
}) {
  const previousDisclosureOwnerCountRef = useRef<number | null>(null);
  const previousDisclosureTrimRevisionRef = useRef(activeWindowTrimRevision);
  useEffect(() => {
    const previousOwnerCount = previousDisclosureOwnerCountRef.current;
    const trimRevisionChanged =
      previousDisclosureTrimRevisionRef.current !== activeWindowTrimRevision;
    previousDisclosureOwnerCountRef.current = renderItems.length;
    previousDisclosureTrimRevisionRef.current = activeWindowTrimRevision;

    if (
      rememberedDisclosureStateRegistry.size === 0 ||
      (!trimRevisionChanged &&
        previousOwnerCount !== null &&
        renderItems.length >= previousOwnerCount)
    ) {
      return;
    }

    rememberedDisclosureStateRegistry.pruneOwners(
      new Set(renderItems.map((item) => item.id)),
    );
  }, [
    activeWindowTrimRevision,
    rememberedDisclosureStateRegistry,
    renderItems,
  ]);
}
