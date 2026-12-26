import {
  isUrlProjectId,
  isYaSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { dirname, join } from "node:path";
import type { ToolResultMediaStoreOptions } from "../media/ToolResultMediaStore.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { resolveExistingSessionIdentity } from "../routes/session-existing-identity.js";
import type { FocusedSessionWatchManagerOptions } from "../watcher/FocusedSessionWatchManager.js";
import {
  FOCUSED_NATIVE_FAMILIES,
  focusedNativeFile,
} from "../watcher/focused-native-file.js";
import {
  getSessionSources,
  type ProviderResolutionDeps,
  resolveLegacySessionSource,
} from "./provider-resolution.js";
import type { createSessionReaders } from "./session-readers.js";

/** The AppOptions service stored session files are resolved from. */
interface StoredSessionFileOptions {
  sessionMetadataService?: SessionMetadataService;
}

interface StoredSessionFileDeps {
  scanner: ProjectScanner;
  sessionReadLifetime: AbortController;
  /** Both run at each read: the session readers are built after this. */
  readerFactory: ReturnType<typeof createSessionReaders>["readerFactory"];
  sessionProviderResolutionDeps: () => ProviderResolutionDeps;
}

interface StoredSessionFiles {
  /** Directories beside a transcript that hold the media its tools wrote. */
  providerSourceRoots: NonNullable<
    ToolResultMediaStoreOptions["providerSourceRoots"]
  >;
  /** The transcript file a focused session's watch follows. */
  resolveStoredSessionFile: NonNullable<
    FocusedSessionWatchManagerOptions["resolveStoredSessionFile"]
  >;
}

/**
 * Finds the file a session's transcript is stored in, for the services that
 * watch it or read beside it. Both stop answering once reads are aborted.
 */
export function createStoredSessionFiles(
  options: StoredSessionFileOptions,
  {
    scanner,
    sessionReadLifetime,
    readerFactory,
    sessionProviderResolutionDeps,
  }: StoredSessionFileDeps,
): StoredSessionFiles {
  return {
    providerSourceRoots: async ({ provider, projectPath, sessionId }) => {
      if (provider !== "grok" || sessionReadLifetime.signal.aborted) return [];
      const identity = await resolveExistingSessionIdentity({
        sessionId,
        requestProjectId: toUrlProjectId(projectPath),
        preferredProvider: provider,
        metadata: options.sessionMetadataService?.getMetadata(sessionId),
        folderOptional: true,
        scanner,
        providerDeps: sessionProviderResolutionDeps(),
      });
      if (
        identity?.native?.family !== "grok" ||
        sessionReadLifetime.signal.aborted
      )
        return [];
      const reader = readerFactory(
        { ...identity.transcriptProject, provider: identity.provider },
        identity.native,
      );
      const file = await reader.getSessionFilePath?.(identity.native.id);
      return file && !sessionReadLifetime.signal.aborted
        ? [join(dirname(file), "images"), join(dirname(file), "videos")]
        : [];
    },
    resolveStoredSessionFile: async (
      { sessionId, projectId, providerHint },
      signal,
    ) => {
      if (signal.aborted || sessionReadLifetime.signal.aborted) return null;
      const identity = isYaSessionId(sessionId)
        ? options.sessionMetadataService?.identities?.resolveYa(sessionId)
        : undefined;
      if (!identity) {
        const identities = options.sessionMetadataService?.identities;
        if (!identities) return undefined;
        if (!isUrlProjectId(projectId)) return null;
        const project = await scanner.getOrCreateProject(projectId);
        if (!project || signal.aborted) return null;
        const deps = { ...sessionProviderResolutionDeps(), signal };
        for (const source of getSessionSources(project, deps, providerHint)) {
          const legacy = await resolveLegacySessionSource(
            source,
            sessionId,
            project,
            deps,
          );
          if (!legacy?.native || signal.aborted) continue;
          const filePath = await legacy.source.reader.getSessionFilePath?.(
            legacy.nativeSessionId,
          );
          if (signal.aborted) return null;
          if (filePath && identities.canDiscoverNative(legacy.native))
            return focusedNativeFile(filePath, legacy.native);
        }
        return null;
      }
      const native = identity.native;
      if (!native || !FOCUSED_NATIVE_FAMILIES.includes(native.family))
        return null;
      const project = await scanner.getOrCreateProject(
        identity.projectId,
        undefined,
        { savedSession: true },
      );
      if (!project || signal.aborted) return null;
      const reader = readerFactory(
        { ...project, provider: identity.provider },
        native,
      );
      const filePath = await reader.getSessionFilePath?.(native.id);
      return filePath ? focusedNativeFile(filePath, native) : null;
    },
  };
}
