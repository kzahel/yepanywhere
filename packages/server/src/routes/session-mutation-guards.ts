import { realpath } from "node:fs/promises";
import type { UrlProjectId } from "@yep-anywhere/shared";
import type { Context, Hono } from "hono";
import { limitedLaunchProject } from "../auth/limitedLaunchDirectory.js";
import { principalFor } from "../auth/limitedLaunchPolicy.js";
import { decodeProjectId, encodeProjectId } from "../projects/paths.js";
import { isSameProjectId } from "../projects/projectEquivalence.js";
import type { SessionIdentity } from "../sessions/SessionIdentityStore.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { isTranscriptReadPost } from "./session-hydration-routes.js";
import {
  findSessionWorkProjectId,
  type SessionFolderLookupDeps,
} from "./session-folder-lookup.js";
import { listedProjectId } from "../metadata/session-working-project.js";

export interface SessionMutationGuardDeps extends SessionFolderLookupDeps {
  supervisor: Pick<Supervisor, "getProcessForSession">;
}

const LAUNCH_DIRECTORY_REFUSAL = {
  error: "This session runs in a project where this user cannot start sessions",
};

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
    return;
  });

  // Resuming and reactivating start a process in the session's recorded
  // sandbox directory, like the successors below.
  for (const action of ["resume", "reactivate"]) {
    routes.use(
      `/projects/:projectId/sessions/:sessionId/${action}`,
      async (c, next) => {
        const principal = principalFor(c);
        if (
          principal.kind === "limited" &&
          !(await limitedLaunchProject(
            principal.grants,
            c.req.param("projectId") as UrlProjectId,
            deps.sessionMetadataService?.getMetadata?.(
              c.req.param("sessionId"),
            ),
            await findSessionWorkProjectId(
              deps,
              c.req.param("sessionId"),
              c.req.param("projectId") as UrlProjectId,
            ),
          ))
        )
          return c.json(LAUNCH_DIRECTORY_REFUSAL, 403);
        await next();
        return;
      },
    );
  }
}

/**
 * Judges a stale-handoff, fork or clone, which launch with a session's history,
 * by the project its URL names. Returns the refusal, or the project to admit a
 * limited user's launch under when that is not the URL's.
 *
 * - A limited user's URL must name the session's own project, as
 *   auth/limitedSessionAccess.ts requires, and they must be able to start
 *   sessions in the directory the successor runs in.
 * - The superuser's URL must name a project recorded for the session, or a
 *   link to one: where it is now, where its transcript or process is, or where
 *   its sandbox runs. Nothing should start from a mistaken URL.
 */
export function createSuccessorProjectGuard(
  deps: SessionMutationGuardDeps,
  storedIdentityFor: (sessionId: string) => SessionIdentity | undefined,
) {
  return async (
    c: Context,
    projectId: UrlProjectId,
    sessionId: string,
  ): Promise<
    | { refusal: Response }
    | { refusal?: undefined; launchProjectId?: UrlProjectId }
  > => {
    const refusal = () => ({
      refusal: c.json({ error: "Session not found in this project" }, 404),
    });
    const metadata = deps.sessionMetadataService?.getMetadata?.(sessionId);
    const stored = storedIdentityFor(sessionId)?.projectId;
    const liveOrStored =
      deps.supervisor.getProcessForSession(sessionId)?.projectId ?? stored;
    const saved = metadata?.workingProjectId ?? liveOrStored;
    const ownProject =
      saved && listedProjectId(deps.sessionMetadataService, saved);
    const isOwnProject =
      ownProject === undefined || isSameProjectId(projectId, ownProject);

    const principal = principalFor(c);
    if (principal.kind === "limited") {
      if (!isOwnProject) return refusal();
      const launchProjectId = await limitedLaunchProject(
        principal.grants,
        projectId,
        metadata,
        await findSessionWorkProjectId(deps, sessionId, projectId),
      );
      if (!launchProjectId)
        return { refusal: c.json(LAUNCH_DIRECTORY_REFUSAL, 403) };
      return launchProjectId === projectId ? {} : { launchProjectId };
    }

    if (isOwnProject) return {};
    const sandboxPath = metadata?.sandboxProjectPath;
    const recorded = [
      ownProject,
      liveOrStored,
      stored,
      metadata?.workingProjectId,
      metadata?.transcriptProjectId,
      sandboxPath ? encodeProjectId(sandboxPath) : undefined,
    ].filter((id): id is UrlProjectId => id !== undefined);
    if (recorded.some((id) => isSameProjectId(projectId, id))) return {};
    const [requested, ...targets] = await Promise.all(
      [projectId, ...recorded].map((id) =>
        realpath(decodeProjectId(id)).catch(() => null),
      ),
    );
    return requested && targets.includes(requested) ? {} : refusal();
  };
}
