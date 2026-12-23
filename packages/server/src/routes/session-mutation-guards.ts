import type { UrlProjectId } from "@yep-anywhere/shared";
import type { Context, Hono } from "hono";
import { isLimitedRequest } from "../auth/principal.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { SessionIdentity } from "../sessions/SessionIdentityStore.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { isTranscriptReadPost } from "./session-hydration-routes.js";
import { resolveCanonicalProjectRedirect } from "./session-project-routing.js";

export interface SessionMutationGuardDeps {
  supervisor: Pick<Supervisor, "getProcessForSession">;
  sessionMetadataService?: SessionMetadataService;
}

/**
 * Refusals ahead of the project-scoped session routes. Register before those
 * routes.
 */
export function registerSessionMutationGuards(
  routes: Hono,
  deps: SessionMutationGuardDeps,
): void {
  // Historical executor labels are read-only. Never turn a retired remote
  // session into a local writer through resume, clone, fork or another action.
  routes.use("/projects/:projectId/sessions/:sessionId/*", async (c, next) => {
    if (c.req.method === "POST" && !isTranscriptReadPost(c.req.path)) {
      const sessionId = c.req.param("sessionId");
      const executor =
        deps.sessionMetadataService?.getMetadata?.(sessionId)?.executor ??
        deps.sessionMetadataService?.getExecutor?.(sessionId);
      if (executor) {
        return c.json(
          {
            error: "SSH executors have been removed; this session is read-only",
          },
          410,
        );
      }
    }
    await next();
  });
}

/**
 * Refuses a stale-handoff, fork or clone whose URL names a project other than
 * the session's own; returns null when it may proceed. Those launch in the
 * URL's project with the session's history. Reads redirect to the session's
 * project by the same rule; a launch is refused, so a stale or mistaken URL
 * starts nothing.
 *
 * A sandboxed source with a recorded project path is exempt for the superuser:
 * its copy runs in that recorded project whatever the URL says. A limited
 * user's URL must match regardless, as auth/limitedSessionAccess.ts requires.
 */
export function createSuccessorProjectGuard(
  deps: SessionMutationGuardDeps,
  storedIdentityFor: (sessionId: string) => SessionIdentity | undefined,
) {
  return (
    c: Context,
    projectId: UrlProjectId,
    sessionId: string,
  ): Response | null => {
    const metadata = deps.sessionMetadataService?.getMetadata?.(sessionId);
    const runsInRecordedProject =
      metadata?.sandboxLevel === "project-write" &&
      metadata.sandboxProjectPath !== undefined;
    if (runsInRecordedProject && !isLimitedRequest(c)) return null;
    const canonical = resolveCanonicalProjectRedirect({
      requestProjectId: projectId,
      workingProjectId: metadata?.workingProjectId,
      activeProcessProjectId:
        deps.supervisor.getProcessForSession(sessionId)?.projectId ??
        storedIdentityFor(sessionId)?.projectId,
    });
    return canonical
      ? c.json({ error: "Session not found in this project" }, 404)
      : null;
  };
}
