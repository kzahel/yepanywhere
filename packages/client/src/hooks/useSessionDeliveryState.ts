import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import { useMemo } from "react";
import { resolvePrimaryComposerAction } from "../lib/composerDelivery";
import { getSessionActivityUiState } from "../lib/sessionActivityUi";
import type { getCachedWebTranscriptProjection } from "../lib/webTranscriptProjection";
import type { useSession } from "./useSession";
import type { useVersion } from "./useVersion";

/**
 * What the session is doing now and what that means for a new message:
 * whether the turn can be stopped, whether a message waits, and the
 * composer's primary action.
 */
export function useSessionDeliveryState({
  live: {
    status,
    processState,
    messages,
    sessionLiveness,
    sessionUpdatesConnected,
    deferredMessages,
    isCompacting,
  },
  activityRenderItems,
  versionInfo,
  generallySupportsSteering,
}: {
  live: ReturnType<typeof useSession>;
  activityRenderItems: ReturnType<typeof getCachedWebTranscriptProjection>;
  versionInfo: ReturnType<typeof useVersion>["version"];
  generallySupportsSteering: boolean;
}) {
  const hasSessionUpdateStream =
    status.owner === "self" || status.owner === "external";
  const sessionActivityUi = useMemo(
    () =>
      getSessionActivityUiState({
        owner: status.owner,
        processState,
        items: activityRenderItems,
        messages,
        sessionLiveness,
        hasSessionUpdateStream,
        sessionUpdatesConnected,
      }),
    [
      activityRenderItems,
      hasSessionUpdateStream,
      messages,
      processState,
      sessionLiveness,
      sessionUpdatesConnected,
      status.owner,
    ],
  );
  const canStopOwnedProcess =
    sessionActivityUi.canStopOwnedProcess ||
    (status.owner === "self" &&
      deferredMessages.some(
        (entry) => entry.operation === "compact" && entry.cancellable === false,
      ));
  const hasQueuedCompaction = deferredMessages.some(
    (entry) => entry.operation === "compact",
  );
  const shouldDeferMessages =
    sessionActivityUi.shouldDeferMessages ||
    hasQueuedCompaction ||
    (isCompacting &&
      serverHasCapability(
        versionInfo,
        SERVER_CAPABILITIES.queuedSessionCompaction,
      ));
  const primaryComposerAction = resolvePrimaryComposerAction({
    busy: shouldDeferMessages,
    supportsSteering: generallySupportsSteering,
    hasQueuedCompaction,
  });
  return {
    sessionActivityUi,
    canStopOwnedProcess,
    shouldDeferMessages,
    primaryComposerAction,
  };
}
