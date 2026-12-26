import { isUrlProjectId, type UrlProjectId } from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/index.js";
import {
  type ProjectDisplayNameResolver,
  decodeProjectId,
} from "../projects/paths.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { SessionSummary } from "../supervisor/types.js";
import {
  findSessionListSummaryAcrossProviders,
  findSessionSummaryAcrossProviders,
} from "./provider-resolution.js";
import { applyRecapOverlayToSummary } from "./recap-overlays.js";
import type { createSessionReaders } from "./session-readers.js";
import type { SummaryParserWorkerMode } from "./summary-parser-worker-protocol.js";
import type { GetSessionSummaryOptions, SessionListSummary } from "./types.js";
import {
  filedProjectId,
  sessionWorktreePath,
} from "../metadata/session-working-project.js";

type SessionReaders = ReturnType<typeof createSessionReaders>;

/** The AppOptions values the session summary reads use. */
interface SessionSummaryReadOptions {
  sessionMetadataService?: SessionMetadataService;
  claudeSummaryParserWorkerMode?: SummaryParserWorkerMode;
  codexSummaryParserWorkerMode?: SummaryParserWorkerMode;
}

interface SessionSummaryReadDeps
  extends Pick<
    SessionReaders,
    | "readerFactory"
    | "codexReaderFactory"
    | "grokReaderFactory"
    | "piReaderFactory"
    | "sessionReadersDisposed"
  > {
  sessionReadLifetime: AbortController;
  scanner: ProjectScanner;
  codexSessionsDir: string;
  grokSessionsDir: string;
  piSessionsDir: string;
  projectDisplayName: ProjectDisplayNameResolver;
}

interface SessionSummaryReads {
  getSessionSummary: (
    sessionId: string,
    projectId: string,
    summaryOptions?: GetSessionSummaryOptions,
  ) => Promise<SessionSummary | null>;
  getSessionListSummary: (
    sessionId: string,
    projectId: string,
  ) => Promise<SessionListSummary | null>;
}

/**
 * Reads one session's summary across providers, under its public project.
 * Both reads answer null once the session readers are being disposed.
 */
export function createSessionSummaryReads(
  options: SessionSummaryReadOptions,
  {
    sessionReadLifetime,
    sessionReadersDisposed,
    scanner,
    codexSessionsDir,
    grokSessionsDir,
    piSessionsDir,
    readerFactory,
    codexReaderFactory,
    grokReaderFactory,
    piReaderFactory,
    projectDisplayName,
  }: SessionSummaryReadDeps,
): SessionSummaryReads {
  /** What a summary read from the transcript's own folder is listed as. */
  const listing = (sessionId: string, nativeProjectId: UrlProjectId) => {
    const metadata = options.sessionMetadataService;
    const saved = metadata?.getMetadata(sessionId);
    const projectId = filedProjectId(metadata, saved, nativeProjectId);
    const worktreePath = sessionWorktreePath(metadata, saved, nativeProjectId);
    return {
      projectId,
      projectName: projectDisplayName(decodeProjectId(projectId)),
      ...(worktreePath && { worktreePath }),
    };
  };
  const getSessionSummary = async (
    sessionId: string,
    projectId: string,
    summaryOptions?: GetSessionSummaryOptions,
  ) => {
    if (sessionReadersDisposed()) return null;
    const project = isUrlProjectId(projectId)
      ? await scanner.getOrCreateProject(projectId)
      : null;
    if (!project || sessionReadersDisposed()) return null;
    const resolved = await findSessionSummaryAcrossProviders(
      project,
      sessionId,
      project.id,
      {
        signal: sessionReadLifetime.signal,
        identities: options.sessionMetadataService?.identities,
        getRecordedProvider: (id) =>
          options.sessionMetadataService?.getProvider(id),
        readerFactory,
        codexSessionsDir,
        codexReaderFactory,
        codexSummaryParserWorkerMode: options.codexSummaryParserWorkerMode,
        grokSessionsDir,
        grokReaderFactory,
        piSessionsDir,
        piReaderFactory,
        claudeSummaryParserWorkerMode: options.claudeSummaryParserWorkerMode,
      },
      options.sessionMetadataService?.getProvider(sessionId),
      summaryOptions,
    );
    const summary = resolved?.summary ?? null;
    if (!summary) return null;
    return applyRecapOverlayToSummary(
      { ...summary, ...listing(sessionId, summary.projectId) },
      options.sessionMetadataService?.getRecapMessages(sessionId) ?? [],
    );
  };
  const getSessionListSummary = async (
    sessionId: string,
    projectId: string,
  ) => {
    if (sessionReadersDisposed()) return null;
    const project = isUrlProjectId(projectId)
      ? await scanner.getOrCreateProject(projectId)
      : null;
    if (!project || sessionReadersDisposed()) return null;
    const resolved = await findSessionListSummaryAcrossProviders(
      project,
      sessionId,
      project.id,
      {
        signal: sessionReadLifetime.signal,
        identities: options.sessionMetadataService?.identities,
        getRecordedProvider: (id) =>
          options.sessionMetadataService?.getProvider(id),
        readerFactory,
        codexSessionsDir,
        codexReaderFactory,
        codexSummaryParserWorkerMode: options.codexSummaryParserWorkerMode,
        grokSessionsDir,
        grokReaderFactory,
        piSessionsDir,
        piReaderFactory,
        claudeSummaryParserWorkerMode: options.claudeSummaryParserWorkerMode,
      },
      options.sessionMetadataService?.getProvider(sessionId),
    );
    if (!resolved) return null;
    return {
      ...resolved.summary,
      ...listing(sessionId, resolved.summary.projectId),
    };
  };
  return { getSessionSummary, getSessionListSummary };
}
