import type { LimitedUserGrants } from "@yep-anywhere/shared";
import type { SubscriptionAccessTarget } from "../routes/ws-access-target.js";
import { limitedSessionRefusal } from "./limitedSessionAccess.js";
import { levelFor, sessionUploadDecision } from "./limitedUserPolicy.js";
import type { SessionAccessResolver } from "./sessionAccess.js";

/**
 * Whether a limited user's websocket may open this subscription or session
 * upload. See topics/limited-users.md § Delivery v1 — Authorization.
 */
export async function limitedSocketMayOpen(
  sessionAccess: SessionAccessResolver,
  user: { username: string; grants: LimitedUserGrants },
  target: SubscriptionAccessTarget,
): Promise<boolean> {
  // The activity channel carries events for every project; its rows are
  // filtered by the same grants downstream.
  if (target.kind === "global") return true;
  if (target.kind === "unknown") return false;
  if (target.kind === "session-upload") {
    const { projectId, sessionId } = target;
    const decision = sessionUploadDecision(projectId, sessionId);
    return !(await limitedSessionRefusal(sessionAccess, user, decision));
  }
  const { projectIds, sessionIds } = target;
  if (projectIds.length === 0 && sessionIds.length === 0) return false;
  if (projectIds.some((id) => levelFor(user.grants, id) === "none")) {
    return false;
  }
  for (const sessionId of sessionIds) {
    const facts = await sessionAccess.resolve(sessionId);
    if (!facts) return false;
    if (
      facts.createdByUser !== user.username &&
      levelFor(user.grants, facts.projectId) === "none"
    ) {
      return false;
    }
  }
  return true;
}
