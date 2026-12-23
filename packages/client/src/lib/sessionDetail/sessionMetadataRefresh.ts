import type { SessionMetadata } from "../../types";
import type { SessionMetadataChangedEvent } from "../activityBus";

export function mergeSessionMetadataRefresh(
  prev: SessionMetadata | null,
  incoming: Partial<SessionMetadata>,
): SessionMetadata | null {
  if (!prev) return prev;
  const { createdBySessionId, creation, providerChildren, routerBinding } =
    incoming;
  const creatorChanged =
    createdBySessionId !== undefined &&
    createdBySessionId !== prev.createdBySessionId;
  const creationChanged =
    creation !== undefined &&
    JSON.stringify(creation) !== JSON.stringify(prev.creation);
  const bindingChanged =
    routerBinding !== undefined &&
    JSON.stringify(routerBinding) !== JSON.stringify(prev.routerBinding);
  // An unchanged child list is taken too: having been read again, it is newer.
  return creatorChanged || creationChanged || providerChildren || bindingChanged
    ? {
        ...prev,
        ...(creatorChanged ? { createdBySessionId } : {}),
        ...(creationChanged ? { creation } : {}),
        ...(providerChildren ? { providerChildren } : {}),
        ...(bindingChanged ? { routerBinding } : {}),
      }
    : prev;
}

export function shouldRefreshSessionMetadata(
  event: SessionMetadataChangedEvent,
): boolean {
  return (
    event.nativeSessionId !== undefined ||
    Object.keys(event).every((key) =>
      ["type", "sessionId", "timestamp"].includes(key),
    )
  );
}
