import { type ProviderName, isUrlProjectId } from "@yep-anywhere/shared";
import type { Hono } from "hono";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { createSessionCreationRequests } from "./session-creation-requests.js";
import { inheritedWorkingProject } from "../sessions/session-launch-metadata.js";
import {
  inheritedSandboxSettings,
  sandboxWorkingProjectPath,
} from "../sessions/session-sandbox-inheritance.js";
import { CodexSessionReader } from "../sessions/codex-reader.js";
import { findSessionListSummaryAcrossProviders } from "../sessions/provider-resolution.js";
import {
  type Supervisor,
  ForkSettingsPersistenceError,
} from "../supervisor/Supervisor.js";
import { RouterUnavailable } from "../services/AgentAuthRouter.js";
import {
  isClaudeSdkProviderName,
  isCodexProviderName,
  providerResolutionDeps,
  resolveSessionCloneProvider,
  type SessionProviderResolutionDeps,
} from "./session-provider-resolution.js";
import type { createSuccessorProjectGuard } from "./session-mutation-guards.js";
import { actingUsername } from "../auth/limitedLaunchPolicy.js";
import type { UserUsageService } from "../auth/UserUsageService.js";
import { resolveExistingSessionIdentity } from "./session-existing-identity.js";
import type {
  SessionIdentityLookup,
  SessionIdentity,
} from "../sessions/SessionIdentityStore.js";

/** What the clone route reads from the sessions route deps. */
export interface SessionCloneRouteDeps extends SessionProviderResolutionDeps {
  supervisor: Supervisor;
  scanner: ProjectScanner;
  sessionMetadataService?: SessionMetadataService;
  userUsageService?: UserUsageService;
  codexReaderFactory?: (projectPath: string) => CodexSessionReader;
}

/** The sessions route factory's closures the clone route calls. */
export interface SessionCloneRouteClosures {
  creationForRequest: ReturnType<
    typeof createSessionCreationRequests
  >["creationForRequest"];
  storedIdentityFor: (sessionId: string) => SessionIdentity | undefined;
  successorTarget: ReturnType<typeof createSuccessorProjectGuard>;
}

/**
 * `POST .../sessions/:sessionId/clone`. Registered at the route's old position
 * in the sessions route factory, after the metadata routes, so route order is
 * unchanged.
 */
export function registerSessionCloneRoute(
  routes: Hono,
  deps: SessionCloneRouteDeps,
  closures: SessionCloneRouteClosures,
): void {
  const { creationForRequest, storedIdentityFor, successorTarget } = closures;

  const getCodexReader = (projectPath: string): CodexSessionReader | null =>
    deps.codexReaderFactory?.(projectPath) ??
    (deps.codexSessionsDir
      ? new CodexSessionReader({
          sessionsDir: deps.codexSessionsDir,
          projectPath,
        })
      : null);

  // POST /api/projects/:projectId/sessions/:sessionId/clone - Clone a session
  routes.post("/projects/:projectId/sessions/:sessionId/clone", async (c) => {
    const projectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    const target = await successorTarget(c, projectId, sessionId);
    if (target.refusal) return target.refusal;

    const project = await deps.scanner.getOrCreateProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    if (
      !isClaudeSdkProviderName(project.provider) &&
      !isCodexProviderName(project.provider)
    ) {
      return c.json(
        { error: `Clone is not supported for ${project.provider} sessions` },
        400,
      );
    }

    let body: {
      title?: string;
      provider?: ProviderName;
      parentSessionId?: string | null;
      creationProvenance?: unknown;
    } = {};
    try {
      body = await c.req.json();
    } catch {
      // Body is optional
    }

    if (
      body.parentSessionId !== undefined &&
      body.parentSessionId !== null &&
      typeof body.parentSessionId !== "string"
    ) {
      return c.json({ error: "parentSessionId must be a string or null" }, 400);
    }
    const parentSessionId =
      typeof body.parentSessionId === "string"
        ? body.parentSessionId.trim() || undefined
        : undefined;

    try {
      // A copy of a router-pinned session must be able to keep its account.
      deps.supervisor.assertRouterBindingInheritable(sessionId);
      const sourceIdentity = storedIdentityFor(sessionId);
      const sourceLookup: SessionIdentityLookup = sourceIdentity
        ? { kind: "stored", identity: sourceIdentity }
        : { kind: "legacy" };
      if (sourceIdentity && !sourceIdentity.native)
        return c.json(
          { error: "Session has no native transcript to clone" },
          409,
        );
      if (!project.sessionDir) {
        return c.json({ error: "Session directory not found" }, 500);
      }

      // One operation-scoped identity snapshot owns every native source read.
      const originalMetadata =
        deps.sessionMetadataService?.getMetadata?.(sessionId);
      const sourceProject = await resolveExistingSessionIdentity({
        sessionId,
        requestProjectId: projectId,
        identityLookup: sourceLookup,
        preferredProvider: body.provider,
        metadata: originalMetadata,
        scanner: deps.scanner,
        providerDeps: providerResolutionDeps(deps),
      });
      // Keep the explicit legacy provider-probe boundary when there is no YA row.
      const transcriptProject = sourceProject?.transcriptProject ?? project;
      const transcriptProjectId =
        sourceProject?.transcriptProjectId ?? projectId;
      const originalResolution = await findSessionListSummaryAcrossProviders(
        transcriptProject,
        sessionId,
        transcriptProjectId,
        providerResolutionDeps(deps),
        body.provider,
        sourceLookup,
      );
      if (sourceIdentity && !originalResolution)
        return c.json({ error: "Session native transcript not found" }, 404);
      const originalSession = originalResolution?.summary ?? null;
      let cloneProvider = resolveSessionCloneProvider(
        originalResolution?.source.provider ?? project.provider,
        sourceIdentity?.provider ?? originalMetadata?.provider ?? body.provider,
        originalSession?.provider,
      );

      const originalTitle =
        originalMetadata?.customTitle ?? originalSession?.title;
      const cloneTitle =
        body.title ?? (originalTitle ? `${originalTitle} [cloned]` : undefined);

      let result: { newSessionId: string; entries: number };

      const shouldCloneFromCodex =
        isCodexProviderName(body.provider) ||
        isCodexProviderName(originalResolution?.source.provider) ||
        isCodexProviderName(project.provider) ||
        (!originalSession && project.provider === "claude");

      const cloneSettings = !shouldCloneFromCodex
        ? await deps.supervisor.resolveForkLaunchSettings(
            sessionId,
            project.path,
            cloneProvider,
          )
        : undefined;

      if (shouldCloneFromCodex) {
        const codexReader = getCodexReader(project.path);
        if (!codexReader) {
          return c.json({ error: "Codex session reader not available" }, 500);
        }
        cloneProvider =
          originalResolution?.source.provider ??
          body.provider ??
          (isCodexProviderName(project.provider) ? project.provider : "codex");
        const forkProjectPath = sandboxWorkingProjectPath(
          originalMetadata,
          project.path,
        );
        const fork = await deps.supervisor.forkSession({
          creation: creationForRequest(c, undefined, {
            asideOf: parentSessionId === sessionId ? sessionId : undefined,
          }),
          sessionId,
          projectPath: forkProjectPath,
          // A sandboxed source's clone stays listed with it.
          ...(originalMetadata?.sandboxLevel === "project-write"
            ? {
                workingProjectId: inheritedWorkingProject(
                  originalMetadata,
                  projectId,
                ),
              }
            : {}),
          providerName: cloneProvider,
          title: cloneTitle,
          ...inheritedSandboxSettings(originalMetadata),
        });
        result = {
          newSessionId: fork.sessionId,
          // Older /btw clients use this offset only until their prompt marker
          // arrives. A conservative bound hides inherited text without a scan.
          entries: Number.MAX_SAFE_INTEGER,
        };
      } else {
        const clone = await deps.supervisor.cloneSession({
          sessionId,
          projectPath: originalMetadata?.sandboxProjectPath ?? project.path,
          providerName: cloneProvider,
          title: cloneTitle,
          launchSettings: cloneSettings,
          creation: creationForRequest(c, body.creationProvenance, {
            asideOf: parentSessionId === sessionId ? sessionId : undefined,
          }),
          ...inheritedSandboxSettings(originalMetadata),
        });
        result = {
          newSessionId: clone.sessionId,
          entries: clone.entries ?? Number.MAX_SAFE_INTEGER,
        };
      }
      if (!shouldCloneFromCodex) {
        // The verbatim copy keeps every uuid, so the source's rewound groups
        // and any still-pending rewind mean the same rows in the clone
        // (topics/session-rewind.md).
        await deps.sessionMetadataService?.copyRewindState?.(
          sessionId,
          result.newSessionId,
        );
      }

      void deps.userUsageService?.recordSession(actingUsername(c));
      // /btw asides pass parentSessionId so the child can jump back into the
      // parent viewport. Creation recorded the clone's title, its source and
      // a link to that source; a link to another parent is recorded here.
      if (parentSessionId && parentSessionId !== sessionId) {
        await deps.sessionMetadataService?.updateMetadata(result.newSessionId, {
          parentSessionId,
          parentSessionKind: "btw-aside",
        });
      }

      return c.json({
        sessionId: result.newSessionId,
        messageCount: result.entries,
        clonedFrom: sessionId,
        provider: cloneProvider,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to clone session";
      return c.json(
        {
          error: message,
          ...(error instanceof ForkSettingsPersistenceError
            ? { sessionId: error.sessionId, projectId }
            : {}),
        },
        error instanceof ForkSettingsPersistenceError
          ? (error.status as 409 | 500)
          : error instanceof RouterUnavailable
            ? 409
            : 500,
      );
    }
  });
}
