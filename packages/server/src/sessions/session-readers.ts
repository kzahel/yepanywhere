import {
  nativeSessionFamily,
  type NativeSessionRef,
} from "@yep-anywhere/shared";
import { join } from "node:path";
import type { SessionDiscoveryIndex } from "../indexes/SessionDiscoveryIndex.js";
import { createLruMap } from "../lib/lruCollections.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ModelInfoService } from "../services/ModelInfoService.js";
import { getCodexSandboxSessionsDir } from "../session-sandbox.js";
import type { Project } from "../supervisor/types.js";
import { AntigravitySessionReader } from "./antigravity-reader.js";
import type { SessionCatalogRow } from "./catalog-types.js";
import type { createClaudeTranscriptCache } from "./claude-transcript-cache.js";
import { CodexSessionReader } from "./codex-reader.js";
import { CopilotSessionReader } from "./copilot-reader.js";
import { GrokSessionReader } from "./grok-reader.js";
import { MergedSessionReader } from "./merged-reader.js";
import { OpenCodeSessionReader } from "./opencode-reader.js";
import { PiSessionReader } from "./pi-reader.js";
import { ClaudeSessionReader } from "./reader.js";
import { createSessionReaderAdmission } from "./session-reader-admission.js";
import type { SummaryParserWorkerMode } from "./summary-parser-worker-protocol.js";
import type { ISessionReader } from "./types.js";

/** The AppOptions values the session readers are built from. */
interface SessionReaderOptions {
  antigravitySessionsDir?: string;
  claudeSummaryParserWorkerMode?: SummaryParserWorkerMode;
  codexSummaryParserWorkerMode?: SummaryParserWorkerMode;
  modelInfoService?: ModelInfoService;
  sessionMetadataService?: SessionMetadataService;
}

interface SessionReaderDeps {
  /** Aborted first on disposal, so reads in progress stop early. */
  sessionReadLifetime: AbortController;
  /**
   * Closes everything that may still read a session. Disposal awaits it after
   * aborting reads and before closing the cached readers.
   */
  closeReaderUsers: () => Promise<void>;
  effectiveDataDir: string;
  codexSessionsDir: string;
  grokSessionsDir: string;
  piSessionsDir: string;
  claudeTranscripts: ReturnType<typeof createClaudeTranscriptCache>;
  getCodexDiscoveryIndex: (
    sessionsDir: string,
  ) => SessionDiscoveryIndex | undefined;
  claudeSandboxSessionDirs: () => Map<string, string[]>;
  readCatalogRows: () => Promise<readonly Readonly<SessionCatalogRow>[]>;
}

/**
 * The app's cached session readers: the factories that admit them and the one
 * disposal that closes them after everything that reads through them.
 */
export function createSessionReaders(
  options: SessionReaderOptions,
  {
    sessionReadLifetime,
    closeReaderUsers,
    effectiveDataDir,
    codexSessionsDir,
    grokSessionsDir,
    piSessionsDir,
    claudeTranscripts,
    getCodexDiscoveryIndex,
    claudeSandboxSessionDirs,
    readCatalogRows,
  }: SessionReaderDeps,
) {
  /** Least recently used first; admission is capped at 500 readers. */
  const readerCache = createLruMap<string, ISessionReader>();
  const closeReader = async (
    key: string,
    reader: ISessionReader,
  ): Promise<void> => {
    if (!reader.close) return;
    try {
      await reader.close();
    } catch (error) {
      console.warn(`[App] Failed to close session reader ${key}:`, error);
    }
  };
  let sessionReadersDisposal: Promise<void> | undefined;
  const disposeSessionReaders = (): Promise<void> => {
    // Explicit shutdown and fixture ownership may join the same disposal.
    // Cache the promise before asynchronous cleanup can close shared services.
    sessionReadersDisposal ??= (async () => {
      sessionReadLifetime.abort();
      await closeReaderUsers();
      const entries = Array.from(readerCache.entries());
      readerCache.clear();
      await Promise.all(
        entries.map(([key, reader]) => closeReader(key, reader)),
      );
    })();
    return sessionReadersDisposal;
  };

  const getOrCreateReader = createSessionReaderAdmission(
    readerCache,
    500,
    closeReader,
  );
  const createPiReader = (sessionsDir: string, projectPath: string) =>
    new PiSessionReader({
      sessionsDir,
      projectPath,
      getContextWindow: (model) =>
        options.modelInfoService?.getContextWindow(model, "pi"),
    });
  const readerFactory = (
    project: Project,
    native?: NativeSessionRef,
  ): ISessionReader => {
    if (native) {
      if (nativeSessionFamily(project.provider) !== native.family) {
        throw new Error("Native reader family does not match the YA session");
      }
      switch (native.family) {
        case "claude": {
          const mis = options.modelInfoService;
          return getOrCreateReader(
            `claude-bound::${native.storageScope}`,
            () =>
              new ClaudeSessionReader({
                sessionDir: native.storageScope,
                transcriptCache: claudeTranscripts,
                summaryParserWorkerMode: options.claudeSummaryParserWorkerMode,
                getContextWindow: mis
                  ? (model, provider) => mis.getContextWindow(model, provider)
                  : undefined,
              }),
          );
        }
        case "codex":
          return getOrCreateReader(
            `codex-extra::${native.storageScope}::${project.path}`,
            () => {
              const discoveryIndex = getCodexDiscoveryIndex(
                native.storageScope,
              );
              return new CodexSessionReader({
                sessionsDir: native.storageScope,
                projectPath: project.path,
                summaryParserWorkerMode: options.codexSummaryParserWorkerMode,
                ...(discoveryIndex ? { discoveryIndex } : {}),
              });
            },
          );
        case "opencode":
          return getOrCreateReader(
            `opencode-bound::${native.storageScope}::${project.path}`,
            () =>
              new OpenCodeSessionReader({
                projectPath: project.path,
                databasePath: join(native.storageScope, "opencode.db"),
                storageDir: join(native.storageScope, "storage"),
                nativeStorageScope: native.storageScope,
              }),
          );
        case "antigravity":
          return getOrCreateReader(
            `antigravity-bound::${native.storageScope}::${project.path}`,
            () =>
              new AntigravitySessionReader({
                projectPath: project.path,
                nativeStorageScope: native.storageScope,
                catalogRows: readCatalogRows,
              }),
          );
        case "grok":
          return getOrCreateReader(
            JSON.stringify(["grok-bound", native.storageScope, project.path]),
            () =>
              new GrokSessionReader({
                sessionsDir: native.storageScope,
                projectPath: project.path,
              }),
          );
        case "pi":
          return getOrCreateReader(
            `pi-bound::${native.storageScope}::${project.path}`,
            () => createPiReader(native.storageScope, project.path),
          );
        case "copilot":
          return new CopilotSessionReader(project.path, native.storageScope);
      }
    }
    const mergedKey =
      project.mergedSessionDirs && project.mergedSessionDirs.length > 0
        ? `::merged=${project.mergedSessionDirs.join(",")}`
        : "";

    switch (project.provider) {
      case "codex": {
        const sandboxSessionRoots = [
          ...new Map(
            (
              options.sessionMetadataService?.getProjectWriteSandboxSessions() ??
              []
            ).flatMap((metadata) => {
              if (
                metadata.provider !== "codex" ||
                metadata.sandboxLevel !== "project-write" ||
                !metadata.sandboxStateKey ||
                metadata.workingProjectId !== project.id
              ) {
                return [];
              }
              const root = {
                sessionsDir: getCodexSandboxSessionsDir({
                  dataDir: effectiveDataDir,
                  stateKey: metadata.sandboxStateKey,
                }),
                projectPath: metadata.sandboxProjectPath ?? project.path,
              };
              return [
                [`${root.sessionsDir}\0${root.projectPath}`, root] as const,
              ];
            }),
          ).values(),
        ];
        const sandboxKey =
          sandboxSessionRoots.length > 0
            ? `::sandbox=${sandboxSessionRoots
                .map(
                  ({ sessionsDir, projectPath }) =>
                    `${sessionsDir}:${projectPath}`,
                )
                .join(",")}`
            : "";
        return getOrCreateReader(
          `codex::${project.sessionDir}::${project.path}${sandboxKey}`,
          () => {
            const discoveryIndex = getCodexDiscoveryIndex(project.sessionDir);
            const globalReader = new CodexSessionReader({
              sessionsDir: project.sessionDir,
              projectPath: project.path,
              summaryParserWorkerMode: options.codexSummaryParserWorkerMode,
              ...(discoveryIndex ? { discoveryIndex } : {}),
            });
            if (sandboxSessionRoots.length === 0) {
              return globalReader;
            }
            return new MergedSessionReader([
              ...sandboxSessionRoots.map(
                ({ sessionsDir, projectPath }) =>
                  new CodexSessionReader({
                    sessionsDir,
                    projectPath,
                    summaryParserWorkerMode:
                      options.codexSummaryParserWorkerMode,
                  }),
              ),
              globalReader,
            ]);
          },
        );
      }
      case "codex-oss":
        return getOrCreateReader(
          `codex-oss::${project.sessionDir}::${project.path}`,
          () => {
            const discoveryIndex = getCodexDiscoveryIndex(project.sessionDir);
            return new CodexSessionReader({
              sessionsDir: project.sessionDir,
              projectPath: project.path,
              summaryParserWorkerMode: options.codexSummaryParserWorkerMode,
              ...(discoveryIndex ? { discoveryIndex } : {}),
            });
          },
        );
      case "claude":
      case "claude-gateway":
      case "claude-ollama": {
        const mis = options.modelInfoService;
        const sandboxSessionDirs = (
          claudeSandboxSessionDirs().get(project.id) ?? []
        ).filter((dir) => !project.mergedSessionDirs?.includes(dir));
        const allAdditionalDirs = [
          ...(project.mergedSessionDirs ?? []),
          ...sandboxSessionDirs,
        ];
        const sandboxKey =
          sandboxSessionDirs.length > 0
            ? `::sandbox=${sandboxSessionDirs.join(",")}`
            : "";
        return getOrCreateReader(
          `claude::${project.sessionDir}${mergedKey}${sandboxKey}`,
          () =>
            new ClaudeSessionReader({
              sessionDir: project.sessionDir,
              transcriptCache: claudeTranscripts,
              additionalDirs: allAdditionalDirs,
              summaryParserWorkerMode: options.claudeSummaryParserWorkerMode,
              getContextWindow: mis
                ? (model, provider) => mis.getContextWindow(model, provider)
                : undefined,
            }),
        );
      }
      case "copilot":
        return new CopilotSessionReader(project.path);
      case "opencode":
        return getOrCreateReader(
          `opencode::${project.path}`,
          () =>
            new OpenCodeSessionReader({
              projectPath: project.path,
            }),
        );
      case "antigravity":
        return getOrCreateReader(`antigravity::${project.path}`, () =>
          AntigravitySessionReader.create({
            projectPath: project.path,
            sessionsDir: options.antigravitySessionsDir,
            catalogRows: readCatalogRows,
          }),
        );
      case "grok":
        return getOrCreateReader(
          `grok::${grokSessionsDir}::${project.path}`,
          () =>
            new GrokSessionReader({
              sessionsDir: grokSessionsDir,
              projectPath: project.path,
            }),
        );
      case "pi":
        return getOrCreateReader(`pi::${piSessionsDir}::${project.path}`, () =>
          createPiReader(piSessionsDir, project.path),
        );
    }
  };
  const codexReaderFactory = (
    projectPath: string,
    nativeScope = codexSessionsDir,
  ): CodexSessionReader =>
    getOrCreateReader(`codex-extra::${nativeScope}::${projectPath}`, () => {
      const discoveryIndex = getCodexDiscoveryIndex(nativeScope);
      return new CodexSessionReader({
        sessionsDir: nativeScope,
        projectPath,
        summaryParserWorkerMode: options.codexSummaryParserWorkerMode,
        ...(discoveryIndex ? { discoveryIndex } : {}),
      });
    });
  const grokReaderFactory = (projectPath: string): GrokSessionReader =>
    getOrCreateReader(
      `grok-extra::${grokSessionsDir}::${projectPath}`,
      () =>
        new GrokSessionReader({
          sessionsDir: grokSessionsDir,
          projectPath,
        }),
    );
  const piReaderFactory = (projectPath: string): PiSessionReader =>
    getOrCreateReader(`pi-extra::${piSessionsDir}::${projectPath}`, () =>
      createPiReader(piSessionsDir, projectPath),
    );

  return {
    readerFactory,
    codexReaderFactory,
    grokReaderFactory,
    piReaderFactory,
    disposeSessionReaders,
    /** Whether disposal has begun; no new reader should be admitted after. */
    sessionReadersDisposed: () => sessionReadersDisposal !== undefined,
  };
}
