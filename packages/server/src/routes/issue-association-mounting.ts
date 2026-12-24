import type { HttpBindings } from "@hono/node-server";
import { DEFAULT_ISSUE_SETTINGS, isUrlProjectId } from "@yep-anywhere/shared";
import type { Hono } from "hono";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { RetainedSessionCollections } from "../services/RetainedSessionCollections.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import { IssueIndexer } from "../services/issues/IssueIndexer.js";
import { IssueStore } from "../services/issues/IssueStore.js";
import { IssueConfirmer } from "../services/issues/confirm.js";
import { IssueContentRefresher } from "../services/issues/content.js";
import { IssueCredentials } from "../services/issues/credentials.js";
import {
  issueCatalogSource,
  issueRouteCatalog,
} from "../services/issues/issue-catalog-source.js";
import { IssueStatusRefresher } from "../services/issues/status.js";
import {
  boundSessionSource,
  getSessionSourceForProvider,
  getSessionSources,
  type ProviderResolutionDeps,
  resolveLegacySessionSource,
} from "../sessions/provider-resolution.js";
import type { SqliteDatabase } from "../storage/sqlite.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { EventBus } from "../watcher/index.js";
import { createIssueRoutes } from "./issues.js";

/** The AppOptions services issue associations read. */
interface IssueAssociationOptions {
  eventBus?: EventBus;
  serverSettingsService?: ServerSettingsService;
  sessionMetadataService?: SessionMetadataService;
}

/** createApp locals the issue services close over. */
interface IssueAssociationDeps {
  issueDatabase: SqliteDatabase;
  retainedCollections: RetainedSessionCollections;
  sessionReadLifetime: AbortController;
  scanner: ProjectScanner;
  supervisor: Supervisor;
  effectiveDataDir: string;
  sessionProviderResolutionDeps: () => ProviderResolutionDeps;
}

/**
 * Builds the issue services, mounts their routes and starts the indexer.
 * Without server settings there is no issue configuration, so nothing is built
 * and the result is undefined.
 */
export function mountIssueAssociations(
  app: Hono<{ Bindings: HttpBindings }>,
  options: IssueAssociationOptions,
  {
    issueDatabase,
    retainedCollections,
    sessionReadLifetime,
    scanner,
    supervisor,
    effectiveDataDir,
    sessionProviderResolutionDeps,
  }: IssueAssociationDeps,
) {
  if (!options.serverSettingsService) return undefined;
  const catalog = retainedCollections;
  const metadataService = options.sessionMetadataService;
  const signal = sessionReadLifetime.signal;
  const settings = options.serverSettingsService;
  const readerFor = async (
    projectId: string,
    sessionId: string,
    provider?: import("@yep-anywhere/shared").ProviderName,
  ) => {
    if (!isUrlProjectId(projectId)) return null;
    const project = await scanner.getOrCreateProject(projectId);
    if (!project) return null;
    const deps = sessionProviderResolutionDeps();
    const bound = boundSessionSource(project, sessionId, deps);
    if (bound !== undefined) return bound;
    const source = provider
      ? getSessionSourceForProvider(project, deps, provider)
      : getSessionSources(project, deps)[0];
    const legacy = source
      ? await resolveLegacySessionSource(source, sessionId, project, deps)
      : null;
    return legacy ? { ...legacy, projectId: project.id } : null;
  };
  const issueSettings = () =>
    settings.getSetting("issueAssociations") ?? DEFAULT_ISSUE_SETTINGS;
  const issueCredentials = new IssueCredentials({
    dataDir: effectiveDataDir,
    settings: issueSettings,
  });
  const issueStore = new IssueStore(issueDatabase, issueSettings);
  const confirmer = new IssueConfirmer(issueStore, {
    settings: issueSettings,
    credentials: issueCredentials,
  });
  const content = new IssueContentRefresher(issueStore, {
    settings: issueSettings,
    credentials: issueCredentials,
  });
  const statuses = new IssueStatusRefresher({
    store: issueStore,
    settings: issueSettings,
    credentials: issueCredentials,
  });
  const indexer = new IssueIndexer(issueStore, {
    settings: issueSettings,
    confirm: () => confirmer.schedule(),
    ...issueCatalogSource(catalog, metadataService, signal),
    projectForSession: (id) =>
      metadataService?.getMetadata(id)?.workingProjectId,
    read: async (row, readOptions) => {
      const resolved = await readerFor(
        row.projectId,
        row.sessionId,
        row.provider,
      );
      return (
        resolved?.source.reader.readIssueTextBatch?.(
          resolved.nativeSessionId,
          readOptions,
        ) ?? null
      );
    },
  });
  const issueDisposers: Array<() => void> = [];
  issueDisposers.push(
    settings.onSettingsChanged((next, previous) => {
      if (next.issueAssociations !== previous.issueAssociations)
        indexer.configure();
    }),
  );
  const unsubscribe = options.eventBus?.subscribe((event) => {
    if (event.type === "session-catalog-updated" && !event.catalog.refreshing)
      indexer.refresh(event.catalog);
    if (event.type === "session-metadata-changed" && event.projectId)
      indexer.store.updateProject(event.sessionId, event.projectId);
  });
  if (unsubscribe) issueDisposers.push(unsubscribe);
  app.route(
    "/api",
    createIssueRoutes(
      indexer,
      settings,
      async (projectId, sessionId) => {
        const process = supervisor.getProcessForSession(sessionId);
        const canonical = process?.sessionId ?? sessionId;
        if (canonical !== sessionId) return { available: false };
        const metadata = metadataService?.getMetadata(sessionId);
        if (
          metadata?.workingProjectId &&
          metadata.workingProjectId !== projectId
        )
          return { available: false };
        const physicalProject = metadata?.transcriptProjectId ?? projectId;
        const resolved = await readerFor(
          physicalProject,
          sessionId,
          metadata?.provider,
        );
        if (
          resolved &&
          "native" in resolved &&
          (metadata?.workingProjectId ?? resolved.projectId) !== projectId
        )
          return { available: false };
        const summary = await resolved?.source.reader.getSessionSummary(
          resolved.nativeSessionId,
          resolved.projectId,
          { readMode: "head" },
        );
        return {
          available: Boolean(summary),
          title: metadata?.customTitle ?? summary?.title ?? undefined,
          initialPrompt: summary?.initialPrompt ?? summary?.fullTitle,
          lastAgentText: summary?.lastAgentText,
          model: summary?.model,
          ownership: process
            ? { owner: "self" as const, processId: process.id }
            : summary?.ownership,
          activity: process?.getInfo().state,
          provider: resolved?.source.provider ?? summary?.provider,
          createdAt: summary?.createdAt,
        };
      },
      issueCredentials,
      confirmer,
      issueRouteCatalog(catalog, metadataService, signal),
      statuses,
      content,
    ),
  );
  indexer.configure();
  return {
    indexer,
    /** Stops new work, then waits for what each service has in progress. */
    close: async (): Promise<void> => {
      for (const dispose of issueDisposers) dispose();
      await indexer.close();
      await confirmer.close();
      await content.close();
      await statuses.close();
    },
  };
}
