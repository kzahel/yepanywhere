import {
  isClaudeProviderName,
  isYaSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import type { AppResult } from "../app-result.js";
import type { SessionMetadataService } from "../metadata/index.js";
import {
  boundSessionSource,
  resolveLegacySessionSource,
} from "../sessions/provider-resolution.js";
import type { DebugContext } from "./debug-routes.js";

/** Resolve a public session to the app's scoped Claude reader for debugging. */
export function createDebugSessionSource({
  scanner,
  readerFactory,
  sessionMetadataService,
}: Pick<AppResult, "scanner" | "readerFactory"> & {
  sessionMetadataService: SessionMetadataService;
}): DebugContext["getSessionSource"] {
  return async (projectPath, sessionId) => {
    const identity = isYaSessionId(sessionId)
      ? sessionMetadataService.identities.resolveYa(sessionId)
      : undefined;
    if (identity && !identity.native) return null;
    const project = await scanner.getOrCreateProject(
      identity?.projectId ?? toUrlProjectId(projectPath),
    );
    if (
      !project ||
      !isClaudeProviderName(identity?.provider ?? project.provider)
    )
      return null;
    const bound = boundSessionSource(
      project,
      sessionId,
      { readerFactory },
      identity ? { kind: "stored", identity } : { kind: "legacy" },
    );
    if (bound === null) return null;
    const legacy = bound
      ? undefined
      : await resolveLegacySessionSource(
          {
            reader: readerFactory(project),
            provider: project.provider,
            sessionDir: project.sessionDir,
            kind: "primary",
          },
          sessionId,
          project,
          { readerFactory, identities: sessionMetadataService.identities },
        );
    return bound || legacy
      ? {
          reader: bound?.source.reader ?? legacy!.source.reader,
          nativeSessionId: bound?.nativeSessionId ?? legacy!.nativeSessionId,
          projectId: bound?.projectId ?? project.id,
        }
      : null;
  };
}
