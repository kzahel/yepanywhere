import { CAPABILITY_ID_ALLOCATIONS } from "./capability-ids.js";
import type { ServerCapabilityDefinition } from "./server-capability-definition.js";

export const sessionRowsById = {
  id: CAPABILITY_ID_ALLOCATIONS.sessionRowsById.id,
  name: "session-rows-by-id",
  kind: "permanent",
  area: "sessions",
  introducedIn: "0.16.1",
  advertisement: { kind: "version-implied" },
  description:
    "Retained session reads accept `ids` and answer with those sessions' rows, however old they are.",
  clientFallback:
    "Send no ids. A boss's folder lists its roster by title and link; an old session's badges and menu wait until a list page holds its row.",
  serverContract: {
    routes: ["GET /api/sessions"],
    requestFields: ["ids"],
  },
  lifecycle: {
    kind: "permanent",
    reason:
      "Older servers ignore `ids` and answer with the newest page, so the client does not ask.",
  },
} as const satisfies ServerCapabilityDefinition;
