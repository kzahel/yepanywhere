import { CAPABILITY_ID_ALLOCATIONS } from "./capability-ids.js";
import type { ServerCapabilityDefinition } from "./server-capability-definition.js";

export const deletedWorktreeHandoff = {
  id: CAPABILITY_ID_ALLOCATIONS.deletedWorktreeHandoff.id,
  name: "deleted-worktree-handoff",
  kind: "permanent",
  area: "sessions",
  introducedIn: "0.15.2",
  advertisement: { kind: "version-implied" },
  description:
    "Hand off a session whose Git worktree was deleted into its main project, and report where a handoff starts.",
  clientFallback:
    "Do not offer to continue in the main project. Show the refused send's own message.",
  serverContract: {
    routes: [
      "GET /api/projects/:projectId/sessions/:sessionId/restart/handoff",
      "POST /api/projects/:projectId/sessions/:sessionId/restart",
    ],
    requestFields: ["expectedHandoffTarget"],
    responseFields: ["handoffTarget"],
  },
  lifecycle: {
    kind: "permanent",
    reason:
      "Older servers answer 404 for a handoff of a session whose worktree is gone.",
  },
} as const satisfies ServerCapabilityDefinition;
