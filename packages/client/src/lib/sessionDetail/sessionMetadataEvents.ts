import type { SessionMetadata } from "../../types";
import type {
  SessionMetadataChangedEvent,
  SessionUpdatedEvent,
} from "../activityBus";
import { pickNativeViewerFields } from "../sessionViewerUrl";

/** Values the server derives from the transcript. */
export function applySessionUpdatedEvent(
  prev: SessionMetadata | null,
  event: SessionUpdatedEvent,
): SessionMetadata | null {
  if (!prev) return prev;
  return {
    ...prev,
    ...(event.title !== undefined && { title: event.title }),
    ...(event.messageCount !== undefined && {
      messageCount: event.messageCount,
    }),
    ...(event.updatedAt !== undefined && {
      updatedAt: event.updatedAt,
    }),
    ...(event.contextUsage !== undefined && {
      contextUsage: event.contextUsage,
    }),
    ...(event.model !== undefined && { model: event.model }),
  };
}

/** Values set for the session by a user or its server. */
export function applySessionMetadataChangedEvent(
  prev: SessionMetadata | null,
  event: SessionMetadataChangedEvent,
): SessionMetadata | null {
  if (
    !prev ||
    ![
      event.creation,
      event.nativeSessionId,
      event.title,
      event.archived,
      event.starred,
      event.parentSessionId,
      event.parentSessionKind,
      event.forkedFromSessionId,
      event.promptSuggestionMode,
      event.recapAfterSeconds,
      event.transcriptDisplayObjects,
      event.projectId,
      event.transcriptProjectId,
    ].some((value) => value !== undefined)
  )
    return prev;
  return {
    ...prev,
    ...(event.creation !== undefined && { creation: event.creation }),
    ...pickNativeViewerFields(event),
    customTitle: (event.title ?? prev.customTitle) || undefined,
    ...(event.archived !== undefined && { isArchived: event.archived }),
    ...(event.starred !== undefined && { isStarred: event.starred }),
    ...(event.parentSessionId !== undefined && {
      parentSessionId: event.parentSessionId ?? undefined,
    }),
    ...(event.parentSessionKind !== undefined && {
      parentSessionKind: event.parentSessionKind ?? undefined,
    }),
    ...(event.forkedFromSessionId !== undefined && {
      forkedFromSessionId: event.forkedFromSessionId ?? undefined,
    }),
    ...(event.promptSuggestionMode !== undefined && {
      promptSuggestionMode: event.promptSuggestionMode,
    }),
    ...(event.recapAfterSeconds !== undefined && {
      recapAfterSeconds: event.recapAfterSeconds,
    }),
    ...(event.transcriptDisplayObjects !== undefined && {
      transcriptDisplayObjects: event.transcriptDisplayObjects,
    }),
    ...(event.projectId !== undefined && {
      projectId: event.projectId,
      workingProjectId:
        event.transcriptProjectId === null ? undefined : event.projectId,
    }),
    ...(event.transcriptProjectId !== undefined && {
      transcriptProjectId: event.transcriptProjectId ?? undefined,
    }),
  };
}
