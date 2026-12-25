import type { TranscriptDisplayObject } from "@yep-anywhere/shared";
import { useCallback } from "react";
import type { useSession } from "./useSession";

/** Updates a session's transcript display objects while that session is loaded. */
export function useTranscriptDisplayObjectUpdates(
  updateSession: ReturnType<typeof useSession>["updateSession"],
) {
  const updateTranscriptDisplayObjectsForSession = useCallback(
    (
      targetSessionId: string,
      updater: (
        objects: TranscriptDisplayObject[],
      ) => TranscriptDisplayObject[],
    ) => {
      updateSession((current) => {
        if (!current || current.id !== targetSessionId) {
          return current;
        }
        return {
          ...current,
          transcriptDisplayObjects: updater(
            current.transcriptDisplayObjects ?? [],
          ),
        };
      });
    },
    [updateSession],
  );

  return updateTranscriptDisplayObjectsForSession;
}
