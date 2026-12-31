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
    "Store the provider, model and effort choices the boss composer's + button offers, and start a session under a boss in one request.",
  clientFallback: "Hide the + button and send no presets.",
  serverContract: {
    routes: [
      "GET /api/settings",
      "PUT /api/settings",
      "POST /api/projects/:projectId/session-creations",
    ],
    requestFields: ["projectBoss.presets", "bossProjectId"],
    responseFields: ["projectBoss.presets"],
  },
  lifecycle: {
    kind: "permanent",
    reason:
      "Older servers drop the fields, so a saved preset would vanish and a session would start outside the boss's roster.",
  },
} as const satisfies ServerCapabilityDefinition;

export const projectBossDirectAnswers = {
  id: CAPABILITY_ID_ALLOCATIONS.projectBossDirectAnswers.id,
  name: "project-boss-direct-answers",
  kind: "permanent",
  area: "sessions",
  introducedIn: "0.16.1",
  advertisement: { kind: "version-implied" },
  description:
    "Read the messages around a question of a session under a boss, and tell the boss with its next note what the user answered that session directly.",
  clientFallback:
    "Show no question context on hover and tell the boss nothing. Links, and answers through the ordinary message and input routes, still work.",
  serverContract: {
    routeModules: ["packages/server/src/routes/project-boss-answers.ts"],
    routes: [
      "GET /api/sessions/:sessionId/ask-context",
      "POST /api/sessions/:sessionId/project-boss/answers",
    ],
    requestFields: ["around", "before", "after", "pointer", "answer"],
    responseFields: [
      "messages",
      "messages[].html",
      "messages[].questions",
      "recorded",
    ],
  },
  lifecycle: {
    kind: "permanent",
    reason: "Older servers have neither route.",
  },
} as const satisfies ServerCapabilityDefinition;
