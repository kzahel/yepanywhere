import type { SessionIndexService } from "../indexes/index.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { NotificationService } from "../notifications/index.js";
import type { CodexSessionScanner } from "../projects/codex-scanner.js";
import type { ProjectDisplayNameResolver } from "../projects/paths.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { ClearloopBadgeResolver } from "../services/ClearloopService.js";
import type { RetainedSessionCollections } from "../services/RetainedSessionCollections.js";
import type { ProviderChildRelationshipService } from "../sessions/ProviderChildRelationshipService.js";
import type { CodexSessionReader } from "../sessions/codex-reader.js";
import type { GrokSessionReader } from "../sessions/grok-reader.js";
import type { PiSessionReader } from "../sessions/pi-reader.js";
import type { ISessionReader } from "../sessions/types.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { Project } from "../supervisor/types.js";
import type { EventBus } from "../watcher/index.js";

/** Server owners the global session routes read from. */
export interface GlobalSessionsDeps {
  providerChildRelationships?: ProviderChildRelationshipService;
  signal?: AbortSignal;
  retainedCollections?: RetainedSessionCollections;
  scanner: ProjectScanner;
  readerFactory: (project: Project) => ISessionReader;
  supervisor?: Supervisor;
  externalTracker?: ExternalSessionTracker;
  notificationService?: NotificationService;
  sessionIndexService?: SessionIndexService;
  sessionMetadataService?: SessionMetadataService;
  getClearloopBadge?: ClearloopBadgeResolver;
  /** Codex scanner for checking if a project has Codex sessions */
  codexScanner?: CodexSessionScanner;
  /** Codex sessions directory (defaults to ~/.codex/sessions) */
  codexSessionsDir?: string;
  /** Optional shared Codex reader factory for cross-provider session lookups */
  codexReaderFactory?: (projectPath: string) => CodexSessionReader;
  /** Grok sessions directory (defaults to ~/.grok/sessions) */
  grokSessionsDir?: string;
  grokReaderFactory?: (projectPath: string) => GrokSessionReader;
  /** pi sessions directory (defaults to ~/.pi/agent/sessions) */
  piSessionsDir?: string;
  piReaderFactory?: (projectPath: string) => PiSessionReader;
  /** Event bus for cache invalidation */
  eventBus?: EventBus;
  /** Sessions older than this many days are hidden from default scans. 0 disables. */
  sessionAutoArchiveDays?: number;
  /** Names a retained row's project; defaults to the path's name. */
  projectDisplayName?: ProjectDisplayNameResolver;
}

/** The subset that turns retained catalog rows into session items. */
export type RetainedItemsDeps = Pick<
  GlobalSessionsDeps,
  | "signal"
  | "sessionMetadataService"
  | "supervisor"
  | "externalTracker"
  | "notificationService"
  | "sessionAutoArchiveDays"
  | "projectDisplayName"
  | "providerChildRelationships"
>;
