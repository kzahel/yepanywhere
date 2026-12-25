import type { HttpBindings } from "@hono/node-server";
import type { Hono } from "hono";
import type { SessionIndexService } from "../indexes/index.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { AgentAuthRouter } from "../services/AgentAuthRouter.js";
import type { ClearloopBadgeResolver } from "../services/ClearloopService.js";
import { HostAgentProcessService } from "../services/HostAgentProcessService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import { describeNativeProcessSessions } from "../services/host-process-catalog.js";
import type { ProviderChildRelationshipService } from "../sessions/ProviderChildRelationshipService.js";
import type { createSessionReaders } from "../sessions/session-readers.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { createHostAgentProcessesRoutes } from "./host-agent-processes.js";
import { createProcessesRoutes } from "./processes.js";

type SessionReaders = ReturnType<typeof createSessionReaders>;

/** The AppOptions values the process routes read. */
interface ProcessMountOptions {
  externalSessionsEnabled?: boolean;
  sessionMetadataService?: SessionMetadataService;
  sessionIndexService?: SessionIndexService;
  serverSettingsService?: ServerSettingsService;
}

/** createApp locals the process routes read. */
interface ProcessMountDeps
  extends Pick<
    SessionReaders,
    "readerFactory" | "codexReaderFactory" | "grokReaderFactory"
  > {
  providerChildRelationships: ProviderChildRelationshipService;
  agentAuthRouter: AgentAuthRouter;
  supervisor: Supervisor;
  scanner: ProjectScanner;
  codexSessionsDir: string;
  grokSessionsDir: string;
  getClearloopBadge: ClearloopBadgeResolver | undefined;
  /** Asked per request: the retained catalog is built after these routes. */
  readPublishedRows: Parameters<
    typeof describeNativeProcessSessions
  >[0]["readRows"];
}

/**
 * Mounts the routes for the provider processes this server owns and, with
 * server settings, for the agent processes it finds on the host. Returns the
 * host process service for the caller to close.
 */
export function mountProcessRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: ProcessMountOptions,
  {
    providerChildRelationships,
    agentAuthRouter,
    supervisor,
    scanner,
    readerFactory,
    codexReaderFactory,
    grokReaderFactory,
    codexSessionsDir,
    grokSessionsDir,
    getClearloopBadge,
    readPublishedRows,
  }: ProcessMountDeps,
): HostAgentProcessService | undefined {
  app.route(
    "/api/processes",
    createProcessesRoutes({
      providerChildRelationships,
      agentAuthRouter,
      supervisor,
      scanner,
      readerFactory,
      processSessionSourceFactory: (process, project) => {
        const persistedProvider = options.sessionMetadataService?.getProvider(
          process.sessionId,
        );
        const provider = persistedProvider ?? process.provider;

        switch (provider) {
          case "codex":
          case "codex-oss":
            return {
              reader: codexReaderFactory(project.path),
              sessionDir: codexSessionsDir,
            };
          case "grok":
            return {
              reader: grokReaderFactory(project.path),
              sessionDir: grokSessionsDir,
            };
          default:
            return {
              reader: readerFactory(project),
              sessionDir: project.sessionDir,
            };
        }
      },
      sessionIndexService: options.sessionIndexService,
      sessionMetadataService: options.sessionMetadataService,
      getClearloopBadge,
      // Explicit Kill blocks YA's automatic resume gate while preserving the
      // provider transcript for history and deliberate manual continuation.
      blockSessionResume: async ({ sessionId }) => {
        const result = await supervisor.disableSessionAutoResume(sessionId);
        console.log(
          `[Processes] Blocked auto-resume for killed session ${sessionId}` +
            ` (heartbeatDisabled=${result.heartbeatDisabled})`,
        );
        return result;
      },
    }),
  );
  let hostAgentProcessService: HostAgentProcessService | undefined;
  if (options.serverSettingsService) {
    hostAgentProcessService = new HostAgentProcessService(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      describeNativeProcessSessions({
        metadata: options.sessionMetadataService,
        readRows: readPublishedRows,
      }),
    );
    app.route(
      "/api/host-agent-processes",
      createHostAgentProcessesRoutes({
        supervisor,
        serverSettingsService: options.serverSettingsService,
        enabled: options.externalSessionsEnabled !== false,
        service: hostAgentProcessService,
      }),
    );
  }
  return hostAgentProcessService;
}
