import type { SessionRelationshipPage } from "@yep-anywhere/shared";
import type { fetchJSON } from "./sourceApiFetch";

export type SessionCreatorRelationshipDirection = "incoming" | "outgoing";

export function createSessionRelationshipsApi(fetcher: typeof fetchJSON) {
  return {
    read(
      projectId: string,
      sessionId: string,
      cursor?: string,
      signal?: AbortSignal,
      creatorDirection?: SessionCreatorRelationshipDirection,
    ) {
      const query = new URLSearchParams({ limit: "50" });
      if (cursor) query.set("cursor", cursor);
      if (creatorDirection) {
        query.set("direction", creatorDirection);
        query.set("type", "created_session");
      }
      return fetcher<SessionRelationshipPage>(
        `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/relationships?${query}`,
        { signal },
      );
    },
  };
}
