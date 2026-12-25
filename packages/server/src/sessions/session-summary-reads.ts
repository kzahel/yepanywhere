import { isUrlProjectId } from "@yep-anywhere/shared";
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
    const publicProjectId =
      options.sessionMetadataService?.getMetadata(sessionId)
        ?.workingProjectId ?? summary.projectId;
    return applyRecapOverlayToSummary(
      {
        ...summary,
        projectId: publicProjectId,
        projectName: projectDisplayName(decodeProjectId(publicProjectId)),
      },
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
    const publicProjectId =
      options.sessionMetadataService?.getMetadata(sessionId)
        ?.workingProjectId ?? resolved.summary.projectId;
    return {
      ...resolved.summary,
      projectId: publicProjectId,
      projectName: projectDisplayName(decodeProjectId(publicProjectId)),
    };
  };
  return { getSessionSummary, getSessionListSummary };
}
