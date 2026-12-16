import { CAPABILITY_ID_ALLOCATIONS } from "./capability-ids.js";
import type { ServerCapabilityDefinition } from "./server-capability-definition.js";

export const sessionLabels = {
  id: CAPABILITY_ID_ALLOCATIONS.sessionLabels.id,
  name: "session-labels",
  kind: "permanent",
  area: "sessions",
  introducedIn: "0.15.2",
  advertisement: { kind: "version-implied" },
  description:
    "Persist normalized session labels and Inbox visibility on v0 creation and web metadata updates. Return both in session summaries and apply visibility to Inbox tiers.",
  clientFallback:
    "Omit label and visibility writes and the includeHidden Inbox parameter. Render missing fields as no labels and default Inbox visibility.",
  serverContract: {
    routes: [
      "POST /v0/servers/:serverId/sessions",
      "GET /v0/servers/:serverId/capabilities",
      "GET /v0/servers/:serverId/sessions",
      "GET /v0/servers/:serverId/sessions/:sessionId",
      "PUT /api/sessions/:sessionId/metadata",
      "GET /api/sessions",
      "GET /api/projects/:projectId/sessions",
      "GET /api/projects/:projectId/sessions/:sessionId",
      "GET /api/projects/:projectId/sessions/:sessionId/metadata",
      "GET /api/inbox",
      "GET /api/activity/collections",
    ],
    requestFields: ["labels", "inboxVisibility", "includeHidden"],
    responseFields: ["labels", "inboxVisibility", "sessionLabels"],
    events: ["session-metadata-changed"],
  },
  lifecycle: {
    kind: "permanent",
    reason:
      "Unsupported targets have no label or visibility storage. Callers omit these optional fields and keep the existing Inbox behavior.",
  },
} as const satisfies ServerCapabilityDefinition;
