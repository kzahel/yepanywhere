import {
  nativeSessionFamily,
  parseNativeSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/index.js";
import type { CodexSessionScanner } from "../projects/codex-scanner.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { resolveExistingSessionIdentity } from "../routes/session-existing-identity.js";
import type { SupervisorOptions } from "../supervisor/supervisor-options.js";
import { normalizeSession } from "./normalization.js";
import {
  boundSessionSource,
  getSessionSourceForProvider,
  type ProviderResolutionDeps,
  resolveLegacySessionSource,
} from "./provider-resolution.js";
import type { createSessionReaders } from "./session-readers.js";

type SessionReaders = ReturnType<typeof createSessionReaders>;

/** The AppOptions service the supervisor's session sources read. */
interface SupervisorSessionSourceOptions {
  sessionMetadataService?: SessionMetadataService;
}

export interface SupervisorSessionSourceDeps
  extends Pick<
    SessionReaders,
    | "readerFactory"
    | "codexReaderFactory"
    | "grokReaderFactory"
    | "piReaderFactory"
  > {
  sessionReadLifetime: AbortController;
  scanner: ProjectScanner;
  codexScanner: CodexSessionScanner;
  codexSessionsDir: string;
  grokSessionsDir: string;
  piSessionsDir: string;
  sessionProviderResolutionDeps: () => ProviderResolutionDeps;
}

type SupervisorSessionSources = Required<
  Pick<
    SupervisorOptions,
    | "resolveNativeSessionSource"
    | "recoverSessionLaunchSettings"
    | "readInstructionHistory"
  >
>;

/**
 * What the supervisor reads back from a stored session before it launches one:
 * the native source to fork, the settings to recover and the instructions to
 * restore.
 */
export function createSupervisorSessionSources(
  options: SupervisorSessionSourceOptions,
  {
    sessionReadLifetime,
    scanner,
    readerFactory,
    codexScanner,
    codexSessionsDir,
    codexReaderFactory,
    grokSessionsDir,
    grokReaderFactory,
    piSessionsDir,
    piReaderFactory,
    sessionProviderResolutionDeps,
  }: SupervisorSessionSourceDeps,
): SupervisorSessionSources {
  return {
    resolveNativeSessionSource: async (sessionId, projectPath, provider) => {
      const deps = {
        signal: sessionReadLifetime.signal,
        identities: options.sessionMetadataService?.identities,
        readerFactory,
        codexScanner,
        codexSessionsDir,
        codexReaderFactory,
        grokSessionsDir,
        grokReaderFactory,
        piSessionsDir,
        piReaderFactory,
      };
      const identity = await resolveExistingSessionIdentity({
        sessionId,
        requestProjectId: toUrlProjectId(projectPath),
        preferredProvider: provider,
        metadata: options.sessionMetadataService?.getMetadata(sessionId),
        // Reads history only; launches refuse a missing working folder first.
        folderOptional: true,
        scanner,
        providerDeps: deps,
      });
      if (!identity)
        throw new Error("Session has no readable native fork source");
      const source = identity.native
        ? {
            reader: readerFactory(
              { ...identity.transcriptProject, provider: identity.provider },
              identity.native,
            ),
          }
        : getSessionSourceForProvider(
            identity.transcriptProject,
            deps,
            identity.provider,
          );
      const native =
        identity.native ??
        (await source?.reader.getNativeSessionRef?.(
          parseNativeSessionId(sessionId),
        ));
      if (!native || native.family !== nativeSessionFamily(provider))
        throw new Error(
          "Session native fork source does not match the provider",
        );
      // A fileless native store still needs authoritative existence/membership
      // proof; the stored binding alone cannot certify a live provider source.
      const proven = identity.native
        ? await source?.reader.getNativeSessionRef?.(native.id)
        : native;
      if (
        !proven ||
        proven.id !== native.id ||
        proven.family !== native.family ||
        proven.storageScope !== native.storageScope
      )
        throw new Error("Session has no matching readable native source");
      const filePath = await source?.reader.getSessionFilePath?.(native.id);
      if (sessionReadLifetime.signal.aborted)
        throw new DOMException(
          "Native source acquisition cancelled",
          "AbortError",
        );
      return {
        native,
        ...(filePath ? { filePath } : {}),
        projectId: identity.transcriptProjectId,
      };
    },
    recoverSessionLaunchSettings: async (sessionId, projectId, provider) => {
      const project = await scanner.getOrCreateProject(projectId);
      if (!project) return undefined;
      const deps = sessionProviderResolutionDeps();
      const bound = boundSessionSource(project, sessionId, deps);
      if (bound === null) return undefined;
      const recoveryProvider =
        bound?.source.provider ?? provider ?? project.provider;
      if (recoveryProvider !== "codex" && recoveryProvider !== "codex-oss") {
        return undefined;
      }
      const legacy = bound
        ? undefined
        : await resolveLegacySessionSource(
            {
              provider: recoveryProvider,
              reader: readerFactory({
                ...project,
                provider: recoveryProvider,
                sessionDir: codexSessionsDir,
              }),
              sessionDir: codexSessionsDir,
              kind: "codex",
            },
            sessionId,
            project,
            deps,
          );
      return (
        bound?.source.reader ?? legacy?.source.reader
      )?.getRecoveredLaunchSettings?.(
        bound?.nativeSessionId ?? legacy!.nativeSessionId,
      );
    },
    readInstructionHistory: async (sessionId, projectId, provider) => {
      const project = await scanner.getOrCreateProject(projectId);
      if (!project)
        throw new Error("Instruction history project is unavailable");
      const deps = sessionProviderResolutionDeps();
      const bound = boundSessionSource(project, sessionId, deps);
      if (bound === null)
        throw new Error("Instruction history has no native source");
      const candidate = bound
        ? undefined
        : getSessionSourceForProvider(project, deps, provider);
      const legacy = candidate
        ? await resolveLegacySessionSource(candidate, sessionId, project, deps)
        : undefined;
      const reader = bound?.source.reader ?? legacy?.source.reader;
      const loaded = reader
        ? await reader.getSession(
            bound?.nativeSessionId ?? legacy!.nativeSessionId,
            bound?.projectId ?? projectId,
          )
        : null;
      if (!loaded)
        throw new Error(
          "Instruction history is unavailable for resumed session",
        );
      return normalizeSession(loaded).messages.map((message) => ({
        type: message.type,
        uuid: message.uuid,
        subtype:
          typeof message.subtype === "string" ? message.subtype : undefined,
        content: message.message?.content ?? message.content,
        parent_tool_use_id:
          typeof message.parent_tool_use_id === "string"
            ? message.parent_tool_use_id
            : undefined,
      }));
    },
  };
}
