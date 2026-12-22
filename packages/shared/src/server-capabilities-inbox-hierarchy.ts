import { CAPABILITY_ID_ALLOCATIONS } from "./capability-ids.js";
import type { ServerCapabilityDefinition } from "./server-capability-definition.js";

export const inboxHierarchy = {
  id: CAPABILITY_ID_ALLOCATIONS.inboxHierarchy.id,
  name: "inbox-hierarchy",
  kind: "permanent",
  area: "sessions",
  introducedIn: "0.15.2",
  advertisement: { kind: "version-implied" },
  description:
    "Attach same-host created_session lineage to Inbox responses: each row's creator id, non-archived ancestors outside the tiers, and counts of non-archived created children outside the tiers. Limited principals receive none of it.",
  clientFallback:
    "Offer no grouped Inbox. Treat a missing creator id as unknown, and missing parents or child counts as empty; the flat tiers are unchanged.",
  serverContract: {
    routes: ["GET /api/inbox", "GET /api/activity/collections"],
    responseFields: ["createdBySessionId", "parents", "hiddenChildCounts"],
  },
  lifecycle: {
    kind: "permanent",
    reason:
      "Unsupported targets report no Inbox lineage, so their rows cannot be grouped and stay flat.",
  },
} as const satisfies ServerCapabilityDefinition;
