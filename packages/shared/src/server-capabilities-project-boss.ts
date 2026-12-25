import { CAPABILITY_ID_ALLOCATIONS } from "./capability-ids.js";
import type { ServerCapabilityDefinition } from "./server-capability-definition.js";

export const projectBoss = {
  id: CAPABILITY_ID_ALLOCATIONS.projectBoss.id,
  name: "project-boss",
  kind: "permanent",
  area: "sessions",
  introducedIn: "0.15.2",
  advertisement: { kind: "version-implied" },
  description:
    "Record one boss session per project and the sessions under it, send the boss its editable prompts, and store the default-off projectBoss setting.",
  clientFallback:
    "Hide the boss menu entries, sidebar section, session bar, rail entry and settings section, and send no boss request.",
  serverContract: {
    routeModules: ["packages/server/src/routes/project-boss.ts"],
    routes: [
      "GET /api/project-bosses",
      "PUT /api/sessions/:sessionId/project-boss",
      "DELETE /api/sessions/:sessionId/project-boss",
    ],
    requestFields: ["role", "projectId", "settings.projectBoss"],
    responseFields: ["enabled", "bosses", "members", "settings.projectBoss"],
    events: ["session-metadata-changed"],
  },
  lifecycle: {
    kind: "permanent",
    reason:
      "Servers before 0.15.2 have no boss relation or route; the client only hides the feature.",
  },
} as const satisfies ServerCapabilityDefinition;
