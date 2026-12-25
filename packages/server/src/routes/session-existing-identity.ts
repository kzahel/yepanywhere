import {
  nativeSessionFamily,
  type ProviderName,
  type UrlProjectId,
  type NativeSessionRef,
} from "@yep-anywhere/shared";
import type {
  SessionMetadata,
  SessionMetadataService,
} from "../metadata/SessionMetadataService.js";
import {
  selectStoredIdentity,
  type SessionIdentity,
  type SessionIdentityLookup,
} from "../sessions/SessionIdentityStore.js";
import {
  encodeProjectId,
  isDetachedProjectPath,
  isProjectFolder,
} from "../projects/paths.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { isRecordedClaudeWorktree } from "../sessions/claude-relocation.js";
import {
  findNativeSessionProjectAcrossProviders,
  getSessionSources,
  getSessionSourceForProvider,
  resolveLegacySessionSource,
  findSessionListSummaryAcrossProviders,
  type ProviderResolutionDeps,
} from "../sessions/provider-resolution.js";
import type { Project } from "../supervisor/types.js";

export interface ExistingSessionIdentity {
  provider: ProviderName;
  transcriptProject: Project;
  transcriptProjectId: UrlProjectId;
  workingProject: Project;
  workingProjectId: UrlProjectId;
  source: "native" | "metadata" | "request" | "identity";
  /** Present only after explicit YA-to-native resolution, never guessed. */
  native?: NativeSessionRef;
  /** A deleted Claude worktree this resolution continued past. */
  deletedWorkingProjectId?: UrlProjectId;
}

interface ExistingSessionIdentityOptions {
  sessionId: string;
  requestProjectId: UrlProjectId;
  preferredProvider?: ProviderName;
  requestFallbackProvider?: ProviderName;
  metadata?: SessionMetadata;
  identityLookup?: SessionIdentityLookup;
  /**
   * Resolve a saved session whose project folder is gone. For callers that
   * read its history, or that refuse a missing folder themselves before
   * starting work; every other caller is refused here.
   */
  folderOptional?: boolean;
  scanner: Pick<ProjectScanner, "getOrCreateProject">;
  providerDeps: ProviderResolutionDeps;
}

/** Settle one transcript project and provider into an identity. */
async function finishIdentity(
  { metadata, scanner, providerDeps }: ExistingSessionIdentityOptions,
  transcriptProject: Project,
  transcriptProjectId: UrlProjectId,
  provider: ProviderName,
  source: ExistingSessionIdentity["source"],
  native?: NativeSessionRef,
): Promise<ExistingSessionIdentity | null> {
  if (providerDeps.signal?.aborted) return null;
  const workingProjectId = metadata?.workingProjectId ?? transcriptProjectId;
  const workingProject =
    workingProjectId === transcriptProjectId
      ? transcriptProject
      : await scanner.getOrCreateProject(workingProjectId);
  return workingProject && !providerDeps.signal?.aborted
    ? {
        provider,
        transcriptProject,
        transcriptProjectId,
        workingProject,
        workingProjectId,
        source,
        ...(native ? { native } : {}),
      }
    : null;
}

/** A recorded identity is authoritative: it resolves here or not at all. */
async function resolveStoredIdentity(
  options: ExistingSessionIdentityOptions,
  identity: SessionIdentity,
): Promise<ExistingSessionIdentity | null> {
  const { sessionId, metadata, scanner, providerDeps } = options;
  if (identity.sessionId !== sessionId || !identity.native) return null;
  const saved = options.folderOptional ? { savedSession: true } : undefined;
  const transcriptProject = await scanner.getOrCreateProject(
    identity.projectId,
    undefined,
    saved,
  );
  if (!transcriptProject || providerDeps.signal?.aborted) return null;
  const workingProjectId = metadata?.workingProjectId ?? identity.projectId;
  const workingProject =
    workingProjectId === identity.projectId
      ? transcriptProject
      : await scanner.getOrCreateProject(workingProjectId, undefined, saved);
  return workingProject && !providerDeps.signal?.aborted
    ? {
        provider: identity.provider,
        transcriptProject,
        transcriptProjectId: identity.projectId,
        workingProject,
        workingProjectId,
        source: "identity",
        native: identity.native,
      }
    : null;
}

async function resolveNativeIdentity(
  options: ExistingSessionIdentityOptions,
  providerPreference: ProviderName | undefined,
): Promise<ExistingSessionIdentity | null> {
  const { sessionId, scanner, providerDeps } = options;
  const native = await findNativeSessionProjectAcrossProviders(
    sessionId,
    providerDeps,
    providerPreference,
  );
  if (!native || providerDeps.signal?.aborted) return null;
  const transcriptProjectId = encodeProjectId(native.projectPath);
  const transcriptProject =
    await scanner.getOrCreateProject(transcriptProjectId);
  if (!transcriptProject || providerDeps.signal?.aborted) return null;
  const source = getSessionSourceForProvider(
    transcriptProject,
    providerDeps,
    native.provider,
  );
  const legacy = source
    ? await resolveLegacySessionSource(
        source,
        sessionId,
        transcriptProject,
        providerDeps,
      )
    : undefined;
  if (legacy === null) return null;
  return finishIdentity(
    options,
    transcriptProject,
    transcriptProjectId,
    providerPreference ?? native.provider,
    "native",
    legacy?.native,
  );
}

/**
 * Look for the session in its recorded transcript project, then the requested
 * one. Undefined when neither lists it; null when the match cannot be used.
 */
async function resolveCandidateProject(
  options: ExistingSessionIdentityOptions,
  providerPreference: ProviderName | undefined,
): Promise<ExistingSessionIdentity | null | undefined> {
  const { sessionId, requestProjectId, metadata, scanner, providerDeps } =
    options;
  const candidateProjectIds = [
    metadata?.transcriptProjectId,
    requestProjectId,
  ].filter(
    (candidate, index, values): candidate is UrlProjectId =>
      candidate !== undefined && values.indexOf(candidate) === index,
  );
  for (const candidateProjectId of candidateProjectIds) {
    if (providerDeps.signal?.aborted) return null;
    const candidateProject =
      await scanner.getOrCreateProject(candidateProjectId);
    if (providerDeps.signal?.aborted) return null;
    if (!candidateProject) continue;
    const resolved = await findSessionListSummaryAcrossProviders(
      candidateProject,
      sessionId,
      candidateProjectId,
      providerDeps,
      providerPreference,
      { kind: "legacy" },
    );
    if (!resolved) continue;
    return finishIdentity(
      options,
      candidateProject,
      candidateProjectId,
      providerPreference ?? resolved.source.provider,
      candidateProjectId === metadata?.transcriptProjectId
        ? "metadata"
        : "request",
      resolved.native,
    );
  }
  return undefined;
}

/** Whether the native lookup could have found a session of this provider. */
function nativeResolutionAvailable(
  providerPreference: ProviderName | undefined,
  providerDeps: ProviderResolutionDeps,
): boolean {
  return providerPreference === "codex" || providerPreference === "codex-oss"
    ? Boolean(providerDeps.codexScanner || providerDeps.codexSessionsDir)
    : providerPreference === "grok"
      ? Boolean(providerDeps.grokSessionsDir)
      : providerPreference === "pi"
        ? Boolean(providerDeps.piSessionsDir)
        : false;
}

/** Take the requested project on the caller's word, short of a conflict. */
async function resolveRequestedProject(
  options: ExistingSessionIdentityOptions,
  fallbackProvider: ProviderName,
): Promise<ExistingSessionIdentity | null> {
  const { sessionId, requestProjectId, metadata, scanner, providerDeps } =
    options;
  const requestProject = await scanner.getOrCreateProject(requestProjectId);
  if (!requestProject || providerDeps.signal?.aborted) return null;
  let nativeRef: NativeSessionRef | undefined;
  let qualifiedNativeReader = false;
  for (const source of getSessionSources(
    requestProject,
    providerDeps,
    fallbackProvider,
  )) {
    const legacy = await resolveLegacySessionSource(
      source,
      sessionId,
      requestProject,
      providerDeps,
      // Inspect other namespaces for conflicts, but require native proof
      // only for the selected fallback provider below.
      { allowMissingNativeProof: true },
    );
    if (!legacy) return null;
    if (
      nativeSessionFamily(source.provider) ===
      nativeSessionFamily(fallbackProvider)
    ) {
      nativeRef ??= legacy.native;
      qualifiedNativeReader ||= source.reader.getNativeSessionRef !== undefined;
    }
  }
  // A missing public resource cannot use provider-side names/format
  // aliases as a substitute for a verified legacy native address.
  if (
    providerDeps.identities &&
    !metadata &&
    qualifiedNativeReader &&
    !nativeRef
  )
    return null;
  return finishIdentity(
    options,
    requestProject,
    requestProjectId,
    fallbackProvider,
    "request",
    nativeRef,
  );
}

export async function resolveExistingSessionIdentity(
  options: ExistingSessionIdentityOptions,
): Promise<ExistingSessionIdentity | null> {
  const {
    sessionId,
    preferredProvider,
    requestFallbackProvider,
    metadata,
    providerDeps,
  } = options;
  if (providerDeps.signal?.aborted) return null;
  const providerPreference = preferredProvider ?? metadata?.provider;

  const storedIdentity = selectStoredIdentity(
    sessionId,
    options.identityLookup,
    (id) => providerDeps.identities?.resolveYa(id),
  );
  if (storedIdentity) {
    return resolveStoredIdentity(options, storedIdentity);
  }

  if (providerPreference) {
    const nativeIdentity = await resolveNativeIdentity(
      options,
      providerPreference,
    );
    if (nativeIdentity) return nativeIdentity;
  }

  const candidate = await resolveCandidateProject(options, providerPreference);
  if (candidate !== undefined) return candidate;

  if (!providerPreference) {
    const nativeIdentity = await resolveNativeIdentity(
      options,
      providerPreference,
    );
    if (nativeIdentity) return nativeIdentity;
  }

  if (providerDeps.signal?.aborted) return null;
  const fallbackProvider = providerPreference ?? requestFallbackProvider;
  if (
    fallbackProvider &&
    !nativeResolutionAvailable(providerPreference, providerDeps)
  ) {
    return resolveRequestedProject(options, fallbackProvider);
  }

  return null;
}

/**
 * A stopped Claude session whose working folder is a worktree Claude recorded
 * for its saved project, since deleted, continues in the saved project: Claude
 * itself continues there and clears its worktree binding. The caller handles
 * other missing folders.
 */
export async function continueAfterDeletedClaudeWorktree<
  T extends ExistingSessionIdentity | null,
>(identity: T): Promise<T> {
  if (
    identity?.native?.family !== "claude" ||
    identity.workingProjectId === identity.transcriptProjectId ||
    isDetachedProjectPath(identity.workingProject.path) ||
    (await isProjectFolder(identity.workingProject.path)) ||
    !(await isProjectFolder(identity.transcriptProject.path)) ||
    !(await isRecordedClaudeWorktree(
      identity.native,
      identity.workingProject.path,
      identity.transcriptProject.path,
    ))
  )
    return identity;
  return {
    ...identity,
    workingProject: identity.transcriptProject,
    workingProjectId: identity.transcriptProjectId,
    deletedWorkingProjectId: identity.workingProjectId,
  };
}

/**
 * After a session continued past its deleted Claude worktree, forget that
 * working project, so a later resume does not depend on the worktree record
 * remaining in the transcript's tail. A project chosen since is kept.
 */
export async function forgetDeletedClaudeWorktree(
  identity: ExistingSessionIdentity | null,
  sessionId: string,
  metadata:
    | Pick<SessionMetadataService, "getMetadata" | "setWorkingProject">
    | undefined,
): Promise<void> {
  const deleted = identity?.deletedWorkingProjectId;
  if (deleted && metadata?.getMetadata(sessionId)?.workingProjectId === deleted)
    await metadata.setWorkingProject(sessionId, undefined, undefined);
}
