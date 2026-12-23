import { CAPABILITY_ID_ALLOCATIONS } from "./capability-ids.js";
import type { ServerCapabilityDefinition } from "./server-capability-definition.js";

export const condensedSessionDetail = {
  id: CAPABILITY_ID_ALLOCATIONS.condensedSessionDetail.id,
  name: "condensed-session-detail",
  kind: "permanent",
  area: "sessions",
  introducedIn: "0.15.2",
  advertisement: {
    kind: "optional-bit",
    index: CAPABILITY_ID_ALLOCATIONS.condensedSessionDetail.id,
  },
  description:
    "Session-detail windows without the tool bodies and old thinking Conversation View hides, plus complete copies of named messages.",
  clientFallback:
    "Send no view field, never call the hydration route, and load complete windows. Reload in full if already loaded trimmed messages can no longer be hydrated.",
  serverContract: {
    routes: [
      "GET /api/projects/:projectId/sessions/:sessionId",
      "POST /api/projects/:projectId/sessions/:sessionId/messages/hydrate",
    ],
    requestFields: ["view", "messageIds"],
    responseFields: [
      "view",
      "messages",
      "messages[]._bodyTrimmed",
      "missingIds",
      "searchLimitReached",
    ],
  },
  lifecycle: {
    kind: "permanent",
    reason:
      "A client may only discard bodies it can fetch back, so an older server must keep receiving complete-window requests.",
  },
} as const satisfies ServerCapabilityDefinition;
