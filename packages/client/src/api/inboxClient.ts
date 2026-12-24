import type { InboxResponse } from "./inbox";
import { fetchJSON } from "./sourceApiFetch";

/**
 * `GET /inbox`. Pass `includeHidden` only to servers advertising
 * `session-labels`; it reveals sessions their Inbox visibility would hide.
 */
export function getInboxRequest(
  projectId?: string,
  summaryMode?: "retained",
  includeHidden?: boolean,
) {
  const params = new URLSearchParams();
  if (projectId) params.set("projectId", projectId);
  if (summaryMode) params.set("summaryMode", summaryMode);
  if (includeHidden) params.set("includeHidden", "1");
  return fetchJSON<InboxResponse>(params.size ? `/inbox?${params}` : "/inbox");
}
