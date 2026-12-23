import type {
  NativeSessionRef,
  ProviderName,
  UrlProjectId,
} from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { BoundSessionReads } from "../sessions/bound-session-reader.js";
import {
  getSessionSources,
  resolveLegacySessionSource,
} from "../sessions/provider-resolution.js";
import {
  selectStoredIdentity,
  type SessionIdentity,
  type SessionIdentityLookup,
} from "../sessions/SessionIdentityStore.js";
import type {
  GetSessionOptions,
  ISessionReader,
  LoadedSession,
} from "../sessions/types.js";
import type { Project } from "../supervisor/types.js";
import { resolveExistingSessionIdentity } from "./session-existing-identity.js";
import {
  type SessionProviderResolutionDeps,
  isClaudeSdkProviderName,
  providerResolutionDeps,
} from "./session-provider-resolution.js";

export interface ProviderSessionLoaderDeps
  extends SessionProviderResolutionDeps {
  scanner: ProjectScanner;
  sessionMetadataService?: SessionMetadataService;
}

/** Reads one session's history window from the provider that holds it. */
export function createProviderSessionLoader(
  deps: ProviderSessionLoaderDeps,
  storedIdentityFor: (sessionId: string) => SessionIdentity | undefined,
) {
  const boundSessionReads = new BoundSessionReads({
    readerFactory: deps.readerFactory,
    sessionIndexService: deps.sessionIndexService,
  });

  const loadProviderSession = async (
    project: Project,
    sessionId: string,
    projectId: UrlProjectId,
    preferredProvider: ProviderName | undefined,
    afterMessageId?: string,
    options?: GetSessionOptions,
    lookup?: SessionIdentityLookup,
  ): Promise<{
    session: LoadedSession | null;
    identity?: SessionIdentity;
    nativeSource?: {
      reader: ISessionReader;
      nativeSessionId: string;
      native?: NativeSessionRef;
    };
  }> => {
    if (deps.signal?.aborted) return { session: null };
    const { tailTurns, ...otherOptions } = options ?? {};
    const readerOptions = (provider: ProviderName) =>
      tailTurns === undefined || provider === "pi" ? options : otherOptions;
    const identity = selectStoredIdentity(sessionId, lookup, storedIdentityFor);
    if (identity) {
      const resolved = await resolveExistingSessionIdentity({
        sessionId,
        requestProjectId: projectId,
        identityLookup: { kind: "stored", identity },
        folderOptional: true,
        metadata: deps.sessionMetadataService?.getMetadata(sessionId),
        scanner: deps.scanner,
        providerDeps: providerResolutionDeps(deps),
      });
      return {
        identity,
        nativeSource: resolved?.native
          ? {
              reader: deps.readerFactory(
                { ...resolved.transcriptProject, provider: resolved.provider },
                resolved.native,
              ),
              nativeSessionId: resolved.native.id,
              native: resolved.native,
            }
          : undefined,
        session: resolved?.native
          ? await boundSessionReads.read({
              sessionId: identity.sessionId,
              provider: resolved.provider,
              native: resolved.native,
              transcriptProject: resolved.transcriptProject,
              projectId,
              afterMessageId,
              options: readerOptions(resolved.provider),
            })
          : null,
      };
    }

    // Explicit retained legacy reader boundary. No managed/unbound identity
    // reaches this path or substitutes its public id for a native address.
    for (const candidate of getSessionSources(
      project,
      providerResolutionDeps(deps),
      preferredProvider,
    )) {
      const legacy = await resolveLegacySessionSource(
        candidate,
        sessionId,
        { ...project, id: projectId },
        providerResolutionDeps(deps),
      );
      if (!legacy) continue;
      const source = legacy.source;
      const summaryHint =
        options?.tailCompactions !== undefined &&
        source.provider === "codex" &&
        deps.sessionIndexService
          ? ((await deps.sessionIndexService.getCachedSessionSummary(
              source.sessionDir,
              projectId,
              legacy.nativeSessionId,
              source.reader,
              // A live Codex rollout grows between index passes, so requiring
              // an exactly-current index meant every mid-turn open of a long
              // session lost the compact-tail window and fell back to reading
              // and normalizing the whole file. The reader takes only
              // head-derived fields from this hint and reads the tail itself.
              { acceptAppendedFile: true },
            )) ??
            (await deps.sessionIndexService.getSessionSummaryWithCache?.(
              source.sessionDir,
              projectId,
              legacy.nativeSessionId,
              source.reader,
            )))
          : null;
      const readOptions = readerOptions(source.provider);
      const loaded = await source.reader.getSession(
        legacy.nativeSessionId,
        projectId,
        isClaudeSdkProviderName(source.provider) && !options?.tailCompactions
          ? undefined
          : afterMessageId,
        summaryHint ? { ...readOptions, summaryHint } : readOptions,
      );
      if (loaded) {
        return {
          session: loaded,
          nativeSource: {
            reader: source.reader,
            nativeSessionId: legacy.nativeSessionId,
            native: legacy.native,
          },
        };
      }
    }

    return { session: null };
  };

  return loadProviderSession;
}
