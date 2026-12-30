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
    "Record one boss session per project and the sessions under it, send the boss its editable prompts, and store the projectBoss setting and the short model names API launches accept.",
  clientFallback:
    "Hide the boss menu entries, sidebar section, session bar, rail entry, settings section and short model names, and send no boss request.",
  serverContract: {
    routeModules: ["packages/server/src/routes/project-boss.ts"],
    routes: [
      "GET /api/project-bosses",
      "PUT /api/sessions/:sessionId/project-boss",
      "DELETE /api/sessions/:sessionId/project-boss",
    ],
    requestFields: [
      "role",
      "projectId",
      "settings.projectBoss",
      "settings.launchModelNames",
    ],
    responseFields: [
      "enabled",
      "bosses",
      "members",
      "members[].pending",
      "settings.projectBoss",
      "settings.launchModelNames",
    ],
    events: ["session-metadata-changed"],
  },
  lifecycle: {
    kind: "permanent",
    reason:
      "Servers before 0.15.2 have no boss relation or route; the client only hides the feature.",
  },
} as const satisfies ServerCapabilityDefinition;

export const projectBossPresets = {
  id: CAPABILITY_ID_ALLOCATIONS.projectBossPresets.id,
  name: "project-boss-presets",
  kind: "permanent",
  area: "sessions",
  introducedIn: "0.16.1",
  advertisement: { kind: "version-implied" },
  description:
    "Store the provider, model and effort choices the boss composer's + button offers for a new session under the boss.",
  clientFallback: "Hide the + button and send no presets.",
  serverContract: {
    routes: ["GET /api/settings", "PUT /api/settings"],
    requestFields: ["projectBoss.presets"],
    responseFields: ["projectBoss.presets"],
  },
  lifecycle: {
    kind: "permanent",
    reason: "Older servers drop the field, so a saved preset would vanish.",
  },
} as const satisfies ServerCapabilityDefinition;
