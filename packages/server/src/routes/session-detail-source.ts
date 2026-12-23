import type {
  NativeSessionRef,
  ProviderName,
  UrlProjectId,
} from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { projectTaskListSnapshots } from "../augments/task-list-augments.js";
import { BoundSessionReads } from "../sessions/bound-session-reader.js";
import { normalizeSession } from "../sessions/normalization.js";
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
import type { Process } from "../supervisor/Process.js";
import type { Project, Session } from "../supervisor/types.js";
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

export type ProviderSessionLoader = ReturnType<
  typeof createProviderSessionLoader
>;

/** The provider a saved session names, if any. */
export function savedSessionProvider(
  service: SessionMetadataService | undefined,
  sessionId: string,
  lookup: SessionIdentityLookup,
): ProviderName | undefined {
  return (
    (lookup.kind === "stored" ? lookup.identity.provider : undefined) ??
    (service?.getProvider(sessionId) as ProviderName | undefined)
  );
}

/** Read options that follow from the session's state, not from the request. */
export function sessionStateReadOptions(
  sessionId: string,
  process: Process | undefined,
  wasEverOwned: boolean,
  service: SessionMetadataService | undefined,
): GetSessionOptions {
  const rewindRecords = service?.getRewindRecords?.(sessionId);
  return {
    ...(rewindRecords?.length ? { rewindRecords } : {}),
    // Only include orphaned tool info if:
    // 1. We previously owned this session (not external)
    // 2. No active process (tools aren't potentially in progress)
    // When we own the session, tools without results might be pending approval
    includeOrphans: wasEverOwned && !process,
    ...(process?.state.type === "in-turn" ||
    process?.state.type === "waiting-input"
      ? { ownedTurnInProgress: true }
      : {}),
  };
}

/** One provider read as normalized messages, under the session's provider. */
export function normalizeLoadedSession(
  loaded: LoadedSession,
  sessionId: string,
  service: SessionMetadataService | undefined,
  provider: ProviderName | undefined,
): Session {
  const session = normalizeSession(loaded, {
    rewindRecords: service?.getRewindRecords?.(sessionId),
  });
  return provider ? { ...session, provider } : session;
}

/** Task lists fold over the whole read, so add them before cutting a window. */
export function withTaskListSnapshots(
  session: Session,
  loaded: LoadedSession,
): Session {
  return isClaudeSdkProviderName(session.provider) && !loaded.projectedMessages
    ? { ...session, messages: projectTaskListSnapshots(session.messages) }
    : session;
}
