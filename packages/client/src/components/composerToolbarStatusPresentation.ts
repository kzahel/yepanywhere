import type { SessionToolbarVisibility } from "../hooks/useSessionToolbarPresence";
import type { ToolbarStatusControl } from "./ComposerToolbarStatusAges";

/** Which status chips show, and whether they float over the composer. */
export function describeToolbarStatusPresentation(
  statusControl: ToolbarStatusControl | null | undefined,
  visibility: SessionToolbarVisibility,
  isCompactStatusMode: boolean,
) {
  // The status ages float whenever the inline expanded row is unavailable:
  // compact viewport, mobile layout, or the sessionStatus toggle off.
  const statusFloats = isCompactStatusMode || !visibility.sessionStatus;
  // The float carries only the two ages. The liveness chip is inline-only:
  // floated it degrades to a bare "now"/"5m" pill with none of the liveness
  // framing the inline row gives it.
  const showLivenessChip =
    !statusFloats && (statusControl?.showLivenessChip ?? false);
  const livenessDisplay = statusControl?.livenessDisplay ?? null;
  const providerRuntimeDisplay = statusControl?.providerRuntimeDisplay ?? null;
  const showPositionChip =
    (statusControl?.showPositionTimestamp ?? false) ||
    (statusFloats && (statusControl?.hasPositionAge ?? false));
  const showLastActivityChip =
    (statusControl?.showLastActivityChip ?? false) ||
    (statusFloats && (statusControl?.hasLastActivityAge ?? false));
  const showProviderRuntimeChip = !!providerRuntimeDisplay;
  const showToolbarStatus =
    showProviderRuntimeChip ||
    showLivenessChip ||
    showPositionChip ||
    showLastActivityChip;
  // The floating presentation needs `[data-status-floats]` so the ages anchor over
  // the composer; wide+enabled keeps the inline row's positioning context.
  const applyStatusFloats =
    isCompactStatusMode || (statusFloats && showToolbarStatus);

  return {
    livenessDisplay,
    providerRuntimeDisplay,
    showLivenessChip,
    showPositionChip,
    showLastActivityChip,
    showProviderRuntimeChip,
    showToolbarStatus,
    applyStatusFloats,
  };
}
