import { CAPABILITY_ID_ALLOCATIONS } from "./capability-ids.js";
import type { ServerCapabilityDefinition } from "./server-capability-definition.js";

export const steerQueuedMessages = {
  id: CAPABILITY_ID_ALLOCATIONS.steerQueuedMessages.id,
  name: "steer-queued-messages",
  kind: "permanent",
  area: "sessions",
  introducedIn: "0.16.1",
  advertisement: { kind: "version-implied" },
  description:
    "Any queued message can be steered, regular ones included, together with every one queued before it. A composer steer can take queued messages along. Settings choose which, and whether they join into one turn.",
  clientFallback:
    "Offer Steer only on patient messages, which take only earlier patient ones along. Hide the two queued-steer settings and send no value for them.",
  serverContract: {
    routes: [
      "POST /api/sessions/:sessionId/deferred/:tempId/steer",
      "POST /api/sessions/:sessionId/messages",
      "GET /api/settings",
      "PUT /api/settings",
    ],
    requestFields: ["composerSteerTakes", "combineSteeredMessages"],
    responseFields: ["composerSteerTakes", "combineSteeredMessages"],
  },
  lifecycle: {
    kind: "permanent",
    reason:
      "Older servers answer 409 for a regular queued message and ignore the settings.",
  },
} as const satisfies ServerCapabilityDefinition;
