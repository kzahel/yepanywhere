/**
 * Whether a limited user may perform one session-scoped operation.
 *
 * Contract: topics/limited-users.md § Delivery v1 — Authorization.
 *
 * Shared by the HTTP middleware and by websocket operations that reach a
 * session without an HTTP request, so the two doors judge alike.
 */

import type { LimitedUserGrants } from "@yep-anywhere/shared";
import { isSameProjectId } from "../projects/projectEquivalence.js";
import {
  type LimitedRouteDecision,
  levelFor,
  satisfies,
} from "./limitedUserPolicy.js";
import type { SessionAccessResolver } from "./sessionAccess.js";

export interface LimitedSessionRefusal {
  status: 403 | 404;
  body: { error: string; reason?: string; staleRedirect?: "stale-handoff" };
}

const SESSION_NOT_FOUND: LimitedSessionRefusal = {
  status: 404,
  body: { error: "Session not found" },
};

/** The refusal for this operation, or null when it may proceed. */
export async function limitedSessionRefusal(
  sessionAccess: Pick<SessionAccessResolver, "resolve" | "isFresh">,
  user: { username: string; grants: LimitedUserGrants },
  decision: Extract<LimitedRouteDecision, { kind: "session" }>,
): Promise<LimitedSessionRefusal | null> {
  const facts = await sessionAccess.resolve(decision.sessionId);
  if (!facts) return SESSION_NOT_FOUND;
  const ownedByCaller = facts.createdByUser === user.username;
  const level = levelFor(user.grants, facts.projectId);
  if (level === "none" && !ownedByCaller) return SESSION_NOT_FOUND;
  if (
    decision.urlProjectId !== undefined &&
    !isSameProjectId(decision.urlProjectId, facts.projectId)
  ) {
    // Handlers read, write and launch in the project the URL names, which
    // the session's grant says nothing about.
    return SESSION_NOT_FOUND;
  }
  if (decision.required === "view") return null;
  if (!satisfies(level, decision.required)) {
    return { status: 403, body: { error: "Not permitted for this user" } };
  }
  if (decision.required === "join" && !facts.sandboxed) {
    // Driving a process that runs outside the sandbox — sending turns,
    // approving tools, changing its permission mode — is the server
    // account's authority, whoever started it and however fresh it is.
    // Its network firewall is part of that sandbox.
    return {
      status: 403,
      body: {
        error:
          "This session runs outside the sandbox or without its network firewall, so this user cannot act in it; start a new session instead",
        reason: "unsandboxed-session",
      },
    };
  }
  if (
    decision.startsTurn &&
    !sessionAccess.isFresh(facts, {
      offsetMinutes: user.grants.joinStaleOffsetMinutes,
    })
  ) {
    // A turn on a cold session re-reads its whole context without the
    // prompt cache, whoever started it. Where the user may start
    // sessions, the client redirects the turn into a new one seeded
    // with a handoff (the `stale-handoff` action) instead.
    return {
      status: 403,
      body: {
        error:
          "This session has gone cold; start a new session instead of resuming it",
        reason: "stale-session",
        ...(level === "new-session"
          ? { staleRedirect: "stale-handoff" as const }
          : {}),
      },
    };
  }
  return null;
}
