import type {
  ProjectDiscoveryObservation,
  ProjectObservationEpoch,
} from "./project-discovery-observation.js";
import {
  ProjectDiscoveryFacts,
  projectInSnapshot,
  isProjectDiscoveryFact,
  cloneSessionCountsByProvider,
  projectDiscoverySnapshot,
  type ProjectSnapshot,
} from "./project-discovery-facts.js";
import type { SqliteDatabase } from "../storage/sqlite.js";
import {
  readClaudeProjectDirectory,
  type ClaudeProjectDirectory,
} from "./claude-project-discovery.js";
import {
  ProjectDiscoveryHandover,
  type ProjectScanTiming,
} from "./project-discovery-handover.js";
import {
  addProviderSessionCount,
  latestActivity,
  withProviderSessionCounts,
  sessionDirectoryFacts,
} from "./project-session-counts.js";
import type { CatalogProjectSource } from "./catalog-projects.js";
import {
  changedProjects,
  joinCatalogProject,
  catalogProjectFor,
  catalogFileProject,
  isHomeFallbackProject,
  registeredProject,
} from "./catalog-projects.js";
import type {
  ProjectWorktreeLinks,
  WorktreeFoldPolicy,
} from "./project-worktree-links.js";
import {
  type ListProjectsOptions,
  WorktreeProjectFolding,
} from "./worktree-project-folding.js";
import { settleDiscovery, type SettledProjects } from "./settled-projects.js";
import { claudeCwdProjectDirectory } from "./claude-project-directory.js";
import type { Dirent } from "node:fs";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  DEFAULT_PROVIDER,
  isClaudeProviderName,
  type ProviderName,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import type { ProjectMetadataService } from "../metadata/index.js";
import type { Project } from "../supervisor/types.js";
import type { EventBus, FileChangeEvent } from "../watcher/index.js";
import { settledCodexProjects } from "./codex-discovery-failure.js";
import { CODEX_SESSIONS_DIR, CodexSessionScanner } from "./codex-scanner.js";
import { enrichProjectPaths, isLaunchablePath } from "./launch-project.js";
import {
  areSourceStatesCompatible,
  isValidCachedSnapshot,
  PROJECT_SCAN_CACHE_VERSION,
  type CachedProjectSnapshotData,
  type ProjectScanSourceState,
} from "./project-scan-cache-file.js";
import {
  CLAUDE_PROJECTS_DIR,
  canonicalizeProjectPath,
  decodeProjectId,
  encodeProjectId,
  getProjectIdentityKey,
  getProjectName,
  isAbsolutePath,
  normalizeProjectPathForDedup,
} from "./paths.js";

export interface ScannerOptions {
  projectFactsDatabase?: SqliteDatabase;
  waitForProjectWatchStartup?: () => Promise<void> | undefined;
  getProviderObservationEpoch?: ProjectObservationEpoch;
  catalogProjects?: CatalogProjectSource;
  projectsDir?: string; // override for testing
  codexSessionsDir?: string; // override for testing
  projectScanCachePath?: string; // optional persistent cache path
  codexScanner?: CodexSessionScanner | null; // shared provider scanner
  enableCodex?: boolean; // whether to include Codex projects (default: true)
  projectMetadataService?: ProjectMetadataService; // for persisting added projects
  /** Optional EventBus for watcher-driven cache invalidation */
  eventBus?: EventBus;
  /** Project snapshot TTL in milliseconds (default: 5000) */
  cacheTtlMs?: number;
  /**
   * Claude transcript directories inside session sandboxes, by project id.
   * Read on every project read, since sandboxes are not in the scanned tree.
   */
  getSandboxSessionDirs?: () => ReadonlyMap<string, readonly string[]>;
  /** Files linked git worktrees under their project; absent lists them apart. */
  worktreeLinks?: ProjectWorktreeLinks;
  /** Defaults to refusing worktrees and projects with different owners. */
  mayFoldWorktree?: WorktreeFoldPolicy;
}

export interface GetProjectOptions {
  /**
   * Reuse an already-resolved project identity even when aggregate project
   * metadata is stale. Path-only routes use this to avoid making an unrelated
   * provider-session inventory scan part of their foreground latency.
   */
  allowStaleSnapshot?: boolean;
  /** A saved session names this project; its folder may be gone. */
  savedSession?: boolean;
}

const CLAUDE_PROJECT_SCAN_BATCH_SIZE = 16;

export class ProjectScanner {
  private projectsDir: string;
  private codexSessionsDir: string;
  private codexScanner: CodexSessionScanner | null;
  private enableCodex: boolean;
  private projectMetadataService: ProjectMetadataService | null;
  private projectMetadataFilePath: string | null;
  private projectScanCachePath: string | null;
  private cacheTtlMs: number;
  private getSandboxSessionDirs:
    | (() => ReadonlyMap<string, readonly string[]>)
    | null;
  private cacheRevision = 0;
  private cleanRevision = 0;
  private snapshotRevision = -1;
  private snapshot: ProjectSnapshot | null = null;
  private claudeDirectories: Map<string, ClaudeProjectDirectory> | null = null;
  private changedClaudeDirectories = new Set<string>();
  private claudeDiscoveryEpoch = 0;
  private claudeDiscovery: Promise<Map<string, ClaudeProjectDirectory>> | null =
    null;
  private inFlightScan: {
    promise: Promise<ProjectSnapshot>;
    revision: number;
  } | null = null;
  private pendingSnapshotSave: {
    snapshot: ProjectSnapshot;
    revision: number;
  } | null = null;
  private snapshotSavePromise: Promise<void> | null = null;
  private retainedInitialization: Promise<void> | null = null;
  private retainedRefresh: Promise<void> | null = null;
  private retainedTimer: ReturnType<typeof setTimeout> | null = null;
  private retainedNeedsRefresh = true;
  private retainedRetryAfter = 0;
  private retainedDiscardStreak = 0;
  private retainedRefreshError: string | undefined;
  private eventBus: EventBus | undefined;
  private unsubscribeEventBus: (() => void) | null = null;
  private disposed = false;
  readonly catalogProjects?: CatalogProjectSource;
  private joined?: {
    base: ProjectSnapshot | null;
    version: string;
    snapshot: ProjectSnapshot;
  };
  private folded?: {
    native: ProjectSnapshot;
    revision: number;
    snapshot: ProjectSnapshot;
  };
  private readonly folding?: WorktreeProjectFolding;
  private projectFacts?: ProjectDiscoveryFacts;
  private readonly handover = new ProjectDiscoveryHandover();
  private published?: ReturnType<typeof changedProjects>;

  constructor(options: ScannerOptions = {}) {
    this.catalogProjects = options.catalogProjects;
    this.projectsDir = options.projectsDir ?? CLAUDE_PROJECTS_DIR;
    this.codexSessionsDir = options.codexSessionsDir ?? CODEX_SESSIONS_DIR;
    this.enableCodex = options.enableCodex ?? true;
    this.codexScanner = this.enableCodex
      ? (options.codexScanner ??
        new CodexSessionScanner({
          sessionsDir: this.codexSessionsDir,
        }))
      : null;
    this.projectMetadataService = options.projectMetadataService ?? null;
    this.projectMetadataFilePath =
      this.projectMetadataService?.getFilePath?.() ?? null;
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? 5000);
    this.projectScanCachePath = options.projectScanCachePath ?? null;
    this.getSandboxSessionDirs = options.getSandboxSessionDirs ?? null;
    this.eventBus = options.eventBus;
    if (options.worktreeLinks)
      this.folding = new WorktreeProjectFolding({
        links: options.worktreeLinks,
        mayFold:
          options.mayFoldWorktree ??
          ((worktree, owner) =>
            this.projectMetadataService?.getProjectOwner(worktree) ===
            this.projectMetadataService?.getProjectOwner(owner)),
        registered: (path, activity) => this.registeredProject(path, activity),
        eventBus: this.eventBus,
      });
    if (options.projectFactsDatabase)
      this.projectFacts = new ProjectDiscoveryFacts({
        database: options.projectFactsDatabase,
        scope: () => ({
          claude: this.projectsDir,
          codex: this.enableCodex ? this.codexSessionsDir : null,
          metadata: this.projectMetadataFilePath,
          metadataRevision:
            this.projectMetadataService?.getDiscoveryRevision?.() ?? 0,
        }),
        waitForProjectWatchStartup: options.waitForProjectWatchStartup,
        getProviderObservationEpoch: options.getProviderObservationEpoch,
        codexSessionsDir: this.codexSessionsDir,
        codexScanner: this.codexScanner,
        queued: () => {
          this.cleanRevision = ++this.cacheRevision;
        },
        changed: (project) => {
          Object.assign(this.snapshot?.byId.get(project.id) ?? {}, project);
          this.joined = undefined;
          this.folded = undefined;
        },
        eventBus: this.eventBus,
        listedProjectId: (id) => this.folding?.owningProjectId(id) ?? id,
        invalidate: () => {
          this.catalogProjects?.invalidate?.();
          this.invalidateCache();
        },
      });

    if (options.eventBus) {
      this.unsubscribeEventBus = options.eventBus.subscribe((event) => {
        if (event.type === "file-change") {
          this.handleFileChange(event);
        } else if (event.type === "session-catalog-updated") {
          const { folding } = this;
          const native = this.sweptProjects();
          if (!folding?.needsSweep(native)) return this.announceCatalog();
          void folding
            .sweep(native)
            .catch((error: unknown) =>
              console.warn("[ProjectScanner] worktree check failed:", error),
            )
            .then(() => this.announceCatalog());
        }
      });
    }
  }

  /** Announce the projects a catalog publication changed. */
  private announceCatalog(): void {
    // A worktree check can outlast disposal, and its stores may be closed.
    if (this.disposed) return;
    const view = this.catalogProjects?.peek();
    if (!view || this.published?.version === view.version) return;
    this.published = changedProjects(
      view,
      this.published ?? this.folded?.snapshot.projects ?? [],
      this.joinedSnapshot().projects,
    );
    if (this.published.announce)
      this.eventBus?.emit({
        type: "projects-changed",
        collectionRefresh: true,
        projectIds: this.published.ids,
        timestamp: new Date().toISOString(),
      });
  }

  /** Every visible folder discovery knows, before worktrees are filed away. */
  private sweptProjects(scanned?: readonly Project[]) {
    return [
      ...(scanned ?? this.snapshot?.projects ?? []),
      ...(this.catalogProjects?.peek().projects ?? []),
    ].filter(({ path }) => !this.isHiddenProjectPath(path));
  }

  /**
   * Set the project metadata service (for late initialization).
   */
  setProjectMetadataService(service: ProjectMetadataService): void {
    this.projectMetadataService = service;
    this.projectMetadataFilePath = service.getFilePath?.() ?? null;
    this.invalidateCache();
  }

  /**
   * The projects the last scan found, without scanning: empty before the
   * first scan. For synchronous callers that can tolerate a stale list.
   */
  cachedProjects(): readonly Pick<Project, "id" | "path">[] {
    return this.joinedSnapshot().projects;
  }

  async listProjects(options?: ListProjectsOptions): Promise<Project[]> {
    const base = await this.getSnapshot();
    await this.catalogProjects?.read(true);
    const folded = options?.worktrees !== "separate";
    const snapshot = folded
      ? this.joinedSnapshot(base)
      : this.nativeSnapshot(base);
    const sandboxDirs = this.sandboxSessionDirs();
    return Promise.all(
      snapshot.projects.map((project) =>
        this.readProject(project, sandboxDirs, folded),
      ),
    );
  }

  /**
   * The projects discovery confirms now, for deciding what a reader YA has not
   * authenticated may open, or what to keep. `listProjects` is a display list:
   * after a failed catalog refresh it still shows the saved rows. Here those
   * rows count only once this process has read every change in the provider
   * stores itself; without them the list is not `complete`. The home folder
   * listed when nothing is found is no project. Files are granted and kept by
   * folder, so a worktree is listed apart.
   */
  async listSettledProjects(): Promise<SettledProjects> {
    const { base, complete } = await settleDiscovery(
      () => this.getSnapshot(),
      this.catalogProjects,
    );
    // Remembered Codex projects are display evidence, not confirmation.
    if (base.codexError) throw base.codexError;
    const { projects } = complete ? this.nativeSnapshot(base) : base;
    return {
      projects: projects.filter(
        (project) =>
          !isHomeFallbackProject(project) &&
          !this.isHiddenProjectPath(project.path),
      ),
      complete,
    };
  }

  /** Catalog production reads only the file-scanner layer, never its own projection. */
  async listFileCatalogProjects(
    onCodexFailure?: (error: Error) => void,
  ): Promise<Project[]> {
    const snapshot = await this.getSnapshot();
    if (snapshot.codexError) onCodexFailure?.(snapshot.codexError);
    return Promise.all(
      snapshot.projects.map((project) =>
        this.readProject(project, this.sandboxSessionDirs(), false),
      ),
    );
  }

  /** The listed projects: native folders with worktrees under their owner. */
  private joinedSnapshot(base = this.snapshot): ProjectSnapshot {
    const native = this.nativeSnapshot(base);
    const revision = this.folding?.revision ?? 0;
    if (this.folded?.native === native && this.folded.revision === revision)
      return this.folded.snapshot;
    const snapshot = this.folding
      ? this.buildSnapshot(
          this.folding
            .fold(native.projects)
            .filter((project) => !this.isHiddenProjectPath(project.path)),
          native.timestamp,
        )
      : native;
    this.folded = { native, revision, snapshot };
    return snapshot;
  }

  /** File and catalog discovery joined, one project per folder. */
  private nativeSnapshot(base: ProjectSnapshot | null): ProjectSnapshot {
    const view = this.catalogProjects?.peek();
    if (!view?.projects.length) return base ?? this.buildSnapshot([]);
    if (this.joined?.base === base && this.joined.version === view.version)
      return this.joined.snapshot;
    const projects = new Map<string, Project>(
      (base?.projects ?? [])
        .filter((project) => catalogFileProject(project, this.catalogProjects))
        .map((project) => [
          getProjectIdentityKey(project.path),
          {
            ...project,
            sessionCountsByProvider: { ...project.sessionCountsByProvider },
          },
        ]),
    );
    for (const native of view.projects) {
      if (this.isHiddenProjectPath(native.path)) continue;
      const key = getProjectIdentityKey(native.path);
      const project = joinCatalogProject(
        projects.get(key),
        native,
        (path, activity) => this.registeredProject(path, activity),
      )!;
      projects.set(key, project);
    }
    for (const metadata of Object.values(
      this.projectMetadataService?.getAllProjects() ?? {},
    )) {
      const project = projects.get(getProjectIdentityKey(metadata.path));
      if (project) project.ownerUsername = metadata.ownerUsername;
    }
    const snapshot = this.buildSnapshot([...projects.values()]);
    this.joined = { base, version: view.version, snapshot };
    return snapshot;
  }

  /** Retained project reads never wait for provider discovery or sandbox counts. */
  async readRetainedProjects(options?: ListProjectsOptions): Promise<{
    projects: Project[];
    complete: boolean;
    refreshing: boolean;
    refreshError?: string;
  }> {
    await this.initializeRetainedProjects();
    if (this.disposed) throw new Error("Project scanner is disposed");
    this.projectFacts?.checkScope();
    this.scheduleRetainedRefresh();
    const catalog = await this.catalogProjects?.read();
    if (this.disposed) throw new Error("Project scanner is disposed");
    const sandboxDirs = this.sandboxSessionDirs();
    const separate = options?.worktrees === "separate";
    const listed = separate
      ? this.nativeSnapshot(this.snapshot)
      : this.joinedSnapshot();
    const projects = new Map(
      listed.projects.map((project) => [
        getProjectIdentityKey(project.path),
        this.cloneProject(project, sandboxDirs),
      ]),
    );
    for (const project of projects.values()) delete project.ownerUsername;
    for (const metadata of Object.values(
      this.projectMetadataService?.getAllProjects() ?? {},
    )) {
      const path = canonicalizeProjectPath(metadata.path);
      if (!separate && this.folding?.isFolded(path)) continue;
      const identity = getProjectIdentityKey(path);
      // Once discovery has run, registration cannot resurrect an absent directory.
      if (this.snapshot && !projects.has(identity)) continue;
      const project =
        projects.get(identity) ??
        this.registeredProject(path, metadata.addedAt);
      project.ownerUsername = metadata.ownerUsername;
      project.name = this.displayName(project);
      projects.set(identity, project);
    }
    return {
      projects: [...projects.values()].filter(
        (project) => !this.isHiddenProjectPath(project.path),
      ),
      complete: this.snapshot !== null && (catalog?.complete ?? true),
      refreshing: Boolean(
        this.retainedRefresh || this.retainedTimer || catalog?.refreshing,
      ),
      ...(catalog?.refreshError ? { refreshError: catalog.refreshError } : {}),
      ...(this.retainedRefreshError
        ? { refreshError: this.retainedRefreshError }
        : {}),
    };
  }

  private registeredProject(path: string, addedAt: string): Project {
    return registeredProject(this.projectsDir, path, addedAt);
  }

  /** Display identity from the last file discovery, with current visibility and name. */
  retainedFileProject(value: string, index: "byId" | "bySessionDirSuffix") {
    const key = index === "byId" ? value : this.normalizeDirSuffix(value);
    const project = this.snapshot?.[index].get(key);
    return project && !this.isHiddenProjectPath(project.path)
      ? { id: project.id, path: project.path, name: this.displayName(project) }
      : null;
  }

  private initializeRetainedProjects(): Promise<void> {
    this.retainedInitialization ??= Promise.resolve()
      .then(async () => {
        if (this.disposed) throw new Error("Project scanner is disposed");
        if (this.snapshot) return;
        const snapshot = await this.loadSnapshotFromDisk(Date.now(), true);
        // A complete read may have published while the saved snapshot was read.
        if (!this.disposed && !this.snapshot && snapshot) {
          this.snapshot = snapshot;
          // Retention is display evidence, never a fresh complete-read cache hit.
          this.cleanRevision = -1;
        }
      })
      .catch((error: unknown) => {
        this.retainedInitialization = null;
        throw error;
      });
    return this.retainedInitialization;
  }

  private scheduleRetainedRefresh(): void {
    if (
      !this.retainedInitialization ||
      this.disposed ||
      this.retainedRefresh ||
      this.retainedTimer ||
      Date.now() < this.retainedRetryAfter ||
      (!this.retainedNeedsRefresh && this.cleanRevision === this.cacheRevision)
    )
      return;
    // Single invalidations coalesce at 300ms; sustained write storms that
    // repeatedly discard retained refreshes back off exponentially up to 5s
    // so external bulk writers cannot pin the main thread in a discard loop.
    const delayMs = !this.snapshot
      ? 0
      : this.retainedDiscardStreak >= 2
        ? Math.min(5_000, 300 * 2 ** (this.retainedDiscardStreak - 1))
        : 300;
    this.retainedTimer = setTimeout(() => {
      this.retainedTimer = null;
      void this.refreshRetainedProjects();
    }, delayMs);
    this.retainedTimer.unref?.();
  }

  /** One finite refresh owns retained project discovery and its notification. */
  refreshRetainedProjects(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.retainedRefresh !== null) return this.retainedRefresh;
    if (this.retainedTimer) clearTimeout(this.retainedTimer);
    this.retainedTimer = null;
    this.retainedNeedsRefresh = false;
    this.retainedRefreshError = undefined;
    const previousIds =
      this.snapshot?.projects.map((project) => project.id) ?? [];
    this.retainedRefresh = this.initializeRetainedProjects()
      .then(() => this.getSnapshot(true))
      .then(async ({ codexError }) => {
        await this.catalogProjects?.read(true);
        if (codexError) throw codexError;
      })
      .catch((error: unknown) => {
        if (this.disposed) return;
        this.retainedNeedsRefresh = true;
        this.retainedRetryAfter = Date.now() + 5_000;
        this.retainedRefreshError =
          error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        this.retainedRefresh = null;
        if (this.disposed) return;
        if (this.eventBus)
          this.published = changedProjects(
            this.published ?? {},
            this.published ?? previousIds.map((id) => ({ id })),
            this.joinedSnapshot().projects,
          );
        this.eventBus?.emit({
          type: "projects-changed",
          collectionRefresh: true,
          projectIds: this.published?.ids ?? [],
          timestamp: new Date().toISOString(),
        });
        this.scheduleRetainedRefresh();
      });
    return this.retainedRefresh;
  }

  invalidateCache(): void {
    this.resetClaudeDiscovery();
    this.codexScanner?.invalidateCache();
    this.invalidateProjectSnapshot();
  }

  private resetClaudeDiscovery(): void {
    this.claudeDiscoveryEpoch += 1;
    this.claudeDirectories = null;
    this.changedClaudeDirectories.clear();
  }

  private invalidateProjectSnapshot(): void {
    this.projectFacts?.invalidate();
    this.cacheRevision += 1;
    this.scheduleRetainedRefresh();
  }

  private async getSnapshot(
    forceRefresh = false,
    projectId?: string,
  ): Promise<ProjectSnapshot> {
    if (this.disposed) throw new Error("Project scanner is disposed");
    const observed =
      !forceRefresh &&
      (await this.projectFacts?.isFresh(
        this.snapshot?.timestamp,
        this.cacheTtlMs,
        projectId,
      ));
    if (this.disposed) throw new Error("Project scanner is disposed");
    if (observed) return this.snapshot!;
    const now = Date.now();
    const scanRevision = this.cacheRevision;
    const isFresh =
      this.snapshot &&
      this.cleanRevision === scanRevision &&
      now - this.snapshot.timestamp < this.cacheTtlMs;

    if (!forceRefresh && isFresh && this.snapshot) {
      return this.snapshot;
    }

    if (this.inFlightScan?.revision === scanRevision) {
      return this.inFlightScan.promise;
    }

    const scanPromise = this.scanFromCacheOrFilesystem(
      now,
      forceRefresh,
      scanRevision,
    )
      .then(({ snapshot, shouldPersist, proof, timing }) => {
        const accepted = !this.disposed && this.cacheRevision === scanRevision;
        if (timing && !this.disposed)
          this.handover.settle(timing, accepted, snapshot.projects.length);
        if (accepted) {
          this.retainedDiscardStreak = 0;
          this.projectFacts?.replace(snapshot.projects, proof);
          this.snapshot = snapshot;
          this.snapshotRevision = scanRevision;
          this.cleanRevision = scanRevision;
          if (shouldPersist) {
            this.scheduleSnapshotSave(snapshot, scanRevision);
          }
        } else if (!this.disposed) {
          this.retainedDiscardStreak += 1;
          // Advance the display snapshot for newer revisions even during a
          // sustained write storm (fencing obsolete older scans), while keeping
          // cleanRevision behind cacheRevision so a trailing refresh converges.
          if (scanRevision > this.snapshotRevision) {
            this.snapshot = snapshot;
            this.snapshotRevision = scanRevision;
          }
          this.scheduleRetainedRefresh();
        }
        return snapshot;
      })
      .finally(() => {
        if (this.inFlightScan?.promise === scanPromise) {
          this.inFlightScan = null;
        }
      });

    this.inFlightScan = { promise: scanPromise, revision: scanRevision };
    return scanPromise;
  }

  private async scanFromCacheOrFilesystem(
    now: number,
    forceRefresh: boolean,
    scanRevision: number,
  ): Promise<{
    snapshot: ProjectSnapshot;
    shouldPersist: boolean;
    proof?: ProjectDiscoveryObservation;
    timing?: ProjectScanTiming;
  }> {
    if (!forceRefresh && this.cleanRevision === scanRevision) {
      const cached = await this.loadSnapshotFromDisk(now);
      if (cached) {
        return { snapshot: cached, shouldPersist: false };
      }
    }

    const observeStartedAt = performance.now();
    const proof = await this.projectFacts?.beginObservation();
    const startedAt = performance.now();
    const handover = this.projectFacts?.observationHandover(proof);
    const coverage = handover ? this.handover.adopt(proof) : undefined;
    if (coverage) {
      if (handover === "changed" && [...coverage.values()].includes("moved"))
        this.catalogProjects?.invalidate?.();
      this.codexScanner?.invalidateUnlessObserved();
    }
    const reuseUnchangedProviders =
      !handover && this.cleanRevision !== scanRevision;
    // Unlike the provider scanners, these directories have no TTL of their own.
    if (!reuseUnchangedProviders && coverage?.get("claude") !== "covered")
      this.resetClaudeDiscovery();
    const registrations = new Map<string, string>();
    let codexError: Error | undefined;
    const projects = await this.scanProjects(
      reuseUnchangedProviders,
      registrations,
      (error) => {
        codexError = error;
      },
    );
    if (proof) proof.registrations = registrations;
    await this.folding?.sweep(this.sweptProjects(projects));
    const snapshot = this.buildSnapshot(projects);
    if (codexError) snapshot.codexError = codexError;
    return {
      snapshot,
      shouldPersist: !codexError,
      // Without proof the next complete read past the TTL tries Codex again.
      proof: codexError ? undefined : proof,
      timing: {
        handover,
        observeMs: startedAt - observeStartedAt,
        startedAt,
      },
    };
  }

  private buildSnapshot(
    projects: Project[],
    timestamp = Date.now(),
  ): ProjectSnapshot {
    return projectDiscoverySnapshot(projects, timestamp, (dir) =>
      this.normalizeDirSuffix(this.sessionDirToSuffix(dir)),
    );
  }

  private async loadSnapshotFromDisk(
    now: number,
    allowStale = false,
  ): Promise<ProjectSnapshot | null> {
    const retained = this.projectFacts?.retained();
    if (retained) return allowStale ? this.buildSnapshot(retained) : null;
    if (!this.projectScanCachePath) return null;

    try {
      const content = await readFile(this.projectScanCachePath, "utf-8");
      const parsed = JSON.parse(content) as unknown;
      if (!isValidCachedSnapshot(parsed)) {
        return null;
      }

      if (!allowStale && now - parsed.generatedAt > this.cacheTtlMs) {
        return null;
      }

      if (allowStale) {
        const source = parsed.sourceState;
        if (
          source.projectsDir !== this.projectsDir ||
          source.codexSessionsDir !== this.codexSessionsDir ||
          source.projectMetadataFilePath !== this.projectMetadataFilePath ||
          source.enableCodex !== this.enableCodex
        )
          return null;
      } else {
        const currentSourceState = await this.getSourceState();
        if (
          !areSourceStatesCompatible(currentSourceState, parsed.sourceState)
        ) {
          return null;
        }
      }

      if (parsed.projects.length === 0) {
        return null;
      }

      const projects: Project[] = [];
      for (const project of parsed.projects) {
        if (!isProjectDiscoveryFact(project)) {
          return null;
        }
        projects.push({
          ...project,
          mergedSessionDirs: project.mergedSessionDirs
            ? [...project.mergedSessionDirs]
            : undefined,
          sessionCountsByProvider: cloneSessionCountsByProvider(
            project.sessionCountsByProvider,
          ),
        });
      }

      return this.buildSnapshot(projects, parsed.generatedAt);
    } catch {
      return null;
    }
  }

  private scheduleSnapshotSave(
    snapshot: ProjectSnapshot,
    revision: number,
  ): void {
    if (this.disposed || !this.projectScanCachePath) return;
    this.pendingSnapshotSave = { snapshot, revision };
    this.startSnapshotSave();
  }

  private startSnapshotSave(): void {
    if (this.snapshotSavePromise || !this.pendingSnapshotSave) return;

    const savePromise = this.drainSnapshotSaves();
    this.snapshotSavePromise = savePromise;
    void savePromise
      .catch((error) => {
        console.warn(
          "[ProjectScanner] failed to persist project scan cache:",
          error,
        );
      })
      .finally(() => {
        if (this.snapshotSavePromise === savePromise) {
          this.snapshotSavePromise = null;
        }
        this.startSnapshotSave();
      });
  }

  private async drainSnapshotSaves(): Promise<void> {
    while (this.pendingSnapshotSave) {
      const pending = this.pendingSnapshotSave;
      this.pendingSnapshotSave = null;
      await this.saveSnapshotToDisk(pending.snapshot, pending.revision);
    }
  }

  private async saveSnapshotToDisk(
    snapshot: ProjectSnapshot,
    revision: number,
  ): Promise<void> {
    if (this.projectFacts || !this.projectScanCachePath) return;
    if (this.cacheRevision !== revision || this.cleanRevision !== revision) {
      return;
    }

    const sourceState = await this.getSourceState();
    const data: CachedProjectSnapshotData = {
      cacheVersion: PROJECT_SCAN_CACHE_VERSION,
      generatedAt: snapshot.timestamp,
      sourceState,
      projects: snapshot.projects,
    };

    await mkdir(dirname(this.projectScanCachePath), { recursive: true });
    const tempPath = `${this.projectScanCachePath}.tmp-${process.pid}-${Date.now()}-${Math.random()
      .toString(16)
      .slice(2)}`;
    try {
      await writeFile(tempPath, JSON.stringify(data), "utf-8");
      if (this.cacheRevision !== revision || this.cleanRevision !== revision) {
        await unlink(tempPath).catch(() => {
          // Best-effort cleanup for an invalidated snapshot.
        });
        return;
      }
      await rename(tempPath, this.projectScanCachePath);
    } catch (error) {
      await unlink(tempPath).catch(() => {
        // Best-effort cleanup for failed atomic writes.
      });
      throw error;
    }
  }

  private async getSourceState(): Promise<ProjectScanSourceState> {
    const [
      projectsDirEntries,
      projectsDirState,
      codexSessionsState,
      metadataState,
    ] = await Promise.all([
      this.getDirectoryEntries(this.projectsDir),
      this.getPathState(this.projectsDir),
      this.getPathState(this.codexSessionsDir),
      this.projectMetadataFilePath
        ? this.getPathState(this.projectMetadataFilePath)
        : Promise.resolve({ exists: false, mtimeMs: null }),
    ]);

    return {
      projectsDir: this.projectsDir,
      projectsDirMtimeMs: projectsDirState.mtimeMs,
      projectsDirExists: projectsDirState.exists,
      projectsDirEntries,
      codexSessionsDir: this.codexSessionsDir,
      codexSessionsDirMtimeMs: codexSessionsState.mtimeMs,
      codexSessionsDirExists: codexSessionsState.exists,
      projectMetadataFilePath: this.projectMetadataFilePath,
      projectMetadataFileMtimeMs: metadataState.mtimeMs,
      projectMetadataFileExists: metadataState.exists,
      enableCodex: this.enableCodex,
    };
  }

  private async getDirectoryEntries(targetPath: string): Promise<string[]> {
    try {
      const entries = await readdir(targetPath, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  }

  private async getPathState(
    targetPath: string,
  ): Promise<{ exists: boolean; mtimeMs: number | null }> {
    try {
      const stats = await stat(targetPath);
      return { exists: true, mtimeMs: stats.mtimeMs };
    } catch {
      return { exists: false, mtimeMs: null };
    }
  }

  private sessionDirToSuffix(sessionDir: string): string {
    // Claude session dirs live under projectsDir; Codex does not.
    const relative = sessionDir.startsWith(this.projectsDir)
      ? sessionDir.slice(this.projectsDir.length)
      : sessionDir;
    return relative.replace(/^[\\/]+/, "");
  }

  private normalizeDirSuffix(value: string): string {
    return value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  }

  /**
   * A user-chosen name replaces the path-derived one on every project read,
   * so the snapshot keeps the path name and the override applies at once.
   */
  private displayName(project: Pick<Project, "id" | "name">): string {
    return (
      this.projectMetadataService?.getProjectNameOverride(project.id) ??
      project.name
    );
  }

  /**
   * Sandboxed sessions keep their Claude transcripts in a YA-private provider
   * root, never in the scanned host tree, and a new one can appear at any
   * time. So they are joined to every project read rather than to the cached
   * scan, as further transcript directories of that project.
   * topics/session-sandboxing.md § Runtime state and scratch space.
   */
  private sandboxSessionDirs(): ReadonlyMap<string, readonly string[]> {
    return this.getSandboxSessionDirs?.() ?? new Map();
  }

  private mergedSessionDirsFor(
    project: Project,
    sandboxDirs: ReadonlyMap<string, readonly string[]>,
  ): string[] | undefined {
    const sandbox = isClaudeProviderName(project.provider)
      ? (sandboxDirs.get(project.id) ?? [])
      : [];
    if (!project.mergedSessionDirs && sandbox.length === 0) return undefined;
    return [
      ...new Set([
        ...(project.mergedSessionDirs ?? []),
        ...sandbox.filter((dir) => dir !== project.sessionDir),
      ]),
    ];
  }

  private cloneProject(
    project: Project,
    sandboxDirs = this.sandboxSessionDirs(),
  ): Project {
    return {
      ...project,
      name: this.displayName(project),
      mergedSessionDirs: this.mergedSessionDirsFor(project, sandboxDirs),
      sessionCountsByProvider: cloneSessionCountsByProvider(
        project.sessionCountsByProvider,
      ),
    };
  }

  /**
   * A project as read: its sandbox directories joined, and their sessions
   * counted with its own, so a project whose only sessions ran sandboxed does
   * not read as empty. Only a project with sandbox directories touches disk.
   * Those of its worktrees count only where `folded` leaves them no own row.
   */
  private async readProject(
    project: Project,
    sandboxDirs = this.sandboxSessionDirs(),
    folded = true,
  ): Promise<Project> {
    const read = this.cloneProject(project, sandboxDirs);
    if (this.projectMetadataService) {
      read.ownerUsername = this.projectMetadataService.getProjectOwner(
        project.path,
      );
      const displayPath = this.projectMetadataService.getProjectDisplayPath(
        project.path,
      );
      if (displayPath) read.displayPath = displayPath;
    }
    const scanned = new Set([
      project.sessionDir,
      ...(project.mergedSessionDirs ?? []),
    ]);
    const worktreeDirs = (
      (folded && this.folding?.memberIds(project.id)) ||
      []
    ).flatMap((id) => sandboxDirs.get(id) ?? []);
    for (const dir of new Set([
      ...(read.mergedSessionDirs ?? []),
      ...worktreeDirs,
    ])) {
      if (scanned.has(dir)) continue;
      const info = await sessionDirectoryFacts(dir);
      if (!info) continue;
      addProviderSessionCount(read, "claude", info.sessionCount);
      read.lastActivity = latestActivity(read.lastActivity, info.lastActivity);
    }
    return read;
  }

  private handleFileChange(event: FileChangeEvent): void {
    const observed = this.projectFacts?.observe(event) ?? false;
    const isCodexDateDir =
      event.provider === "codex" &&
      event.fileType === "other" &&
      this.isCodexDateDirPath(event.path);
    if (
      event.fileType !== "session" &&
      event.fileType !== "agent-session" &&
      !isCodexDateDir
    ) {
      return;
    }

    if (!["claude", "codex"].includes(event.provider)) return;
    if (event.provider === "claude") {
      const parts = relative(this.projectsDir, event.path).split(sep);
      const first = parts[0] ?? "";
      const depth = first.startsWith("-") || /^[a-zA-Z]--/.test(first) ? 1 : 2;
      if (first === ".." || parts.length <= depth) {
        if (!observed) this.resetClaudeDiscovery();
      } else {
        // Even when accepted facts take the change: an invalidation can drop
        // that point update, and only this reaches the next discovery.
        this.changedClaudeDirectories.add(
          join(this.projectsDir, ...parts.slice(0, depth)),
        );
      }
    }
    if (observed) return;
    this.invalidateProjectSnapshot();
    if (event.provider === "codex") {
      this.codexScanner?.invalidateCache(event.path);
    }
  }

  private isCodexDateDirPath(targetPath: string): boolean {
    const rel = relative(this.codexSessionsDir, targetPath);
    if (!rel || rel.startsWith("..")) return false;
    const parts = rel.split(sep).filter(Boolean);
    return (
      parts.length >= 1 &&
      parts.length <= 3 &&
      parts.every((segment) => /^\d{2,4}$/.test(segment))
    );
  }

  private async scanProjects(
    reuseUnchangedProviders = false,
    registrations?: Map<string, string>,
    onCodexFailure?: (error: Error) => void,
  ): Promise<Project[]> {
    const projects: Project[] = [];
    const seenIdentityKeys = new Set<string>();
    // Map from normalized path to project index for cross-machine dedup
    const normalizedIndex = new Map<string, number>();

    // Helper to add a Claude project, merging cross-machine duplicates
    const addOrMerge = (
      rawProjectPath: string,
      sessionDir: string,
      sessionCount: number,
      lastActivity: string | null,
    ) => {
      const projectPath = canonicalizeProjectPath(rawProjectPath);
      if (this.isHiddenProjectPath(projectPath)) return;
      seenIdentityKeys.add(getProjectIdentityKey(projectPath));

      const normalized = normalizeProjectPathForDedup(projectPath);
      const existingIdx = normalizedIndex.get(normalized);

      if (existingIdx !== undefined) {
        // Cross-machine duplicate — merge into existing project
        const existing = projects[existingIdx];
        if (!existing) return;
        const existingSessionCount = existing.sessionCount;
        addProviderSessionCount(existing, "claude", sessionCount);
        if (!existing.mergedSessionDirs) {
          existing.mergedSessionDirs = [];
        }
        if (!existing.mergedSessionDirs.includes(sessionDir)) {
          existing.mergedSessionDirs.push(sessionDir);
        }
        existing.lastActivity = latestActivity(
          existing.lastActivity,
          lastActivity,
        );

        // Prefer the local path for session creation.
        // Remote executor sessions (rsynced) may store a foreign cwd
        // (e.g., /Users/... on a Linux host). Swap to the local path
        // so new sessions can actually spawn in an existing directory.
        const localHome = homedir();
        const localHomePrefix = `${localHome}/`;
        const localHomePrefixWin = `${localHome}\\`;
        const existingIsLocal =
          existing.path.startsWith(localHomePrefix) ||
          existing.path.startsWith(localHomePrefixWin);
        const newIsLocal =
          projectPath.startsWith(localHomePrefix) ||
          projectPath.startsWith(localHomePrefixWin);
        const candidateHasMoreSessions =
          getProjectIdentityKey(existing.path) ===
            getProjectIdentityKey(projectPath) &&
          sessionCount > existingSessionCount;
        const candidateIsEquallyCommonAndLexicalFirst =
          getProjectIdentityKey(existing.path) ===
            getProjectIdentityKey(projectPath) &&
          sessionCount === existingSessionCount &&
          projectPath < existing.path;
        if (
          (!existingIsLocal && newIsLocal) ||
          (existingIsLocal === newIsLocal &&
            (candidateHasMoreSessions ||
              candidateIsEquallyCommonAndLexicalFirst))
        ) {
          existing.path = projectPath;
          existing.id = encodeProjectId(projectPath);
          existing.name = getProjectName(projectPath);
        }
      } else {
        normalizedIndex.set(normalized, projects.length);
        projects.push({
          id: encodeProjectId(projectPath),
          path: projectPath,
          name: getProjectName(projectPath),
          sessionCount,
          sessionCountsByProvider: { claude: sessionCount },
          sessionDir,
          hasCodexSessions: false,
          activeOwnedCount: 0, // populated by route
          activeExternalCount: 0, // populated by route
          lastActivity,
          provider: "claude",
        });
      }
    };

    // Acquire independent inputs together, but drain both before releasing a
    // failed refresh and preserve Claude-first merge precedence below.
    const [claudeResult, codexResult] = await Promise.allSettled([
      this.readClaudeDirectories(),
      this.codexScanner?.listProjects({
        allowStaleSnapshot: reuseUnchangedProviders,
      }) ?? Promise.resolve([]),
    ]);
    if (claudeResult.status === "rejected") throw claudeResult.reason;
    const codexProjects = settledCodexProjects(
      codexResult,
      this.codexSessionsDir,
      () => this.snapshot?.projects ?? this.projectFacts?.retained() ?? [],
      onCodexFailure,
    );

    for (const [dir, info] of claudeResult.value) {
      addOrMerge(info.projectPath, dir, info.sessionCount, info.lastActivity);
    }

    // Build after Claude merging settles its preferred local path. Keep the
    // first identity match, as discovery's provider precedence requires.
    const projectsByIdentity = new Map<string, Project>();
    for (const project of projects) {
      const identity = getProjectIdentityKey(project.path);
      if (!projectsByIdentity.has(identity))
        projectsByIdentity.set(identity, project);
    }

    // Merge Codex projects if enabled
    if (this.codexScanner) {
      for (const codexProject of codexProjects) {
        const projectPath = canonicalizeProjectPath(codexProject.path);
        if (this.isHiddenProjectPath(projectPath)) continue;
        const identity = getProjectIdentityKey(projectPath);
        const existing = projectsByIdentity.get(identity);
        if (existing) {
          addProviderSessionCount(
            existing,
            codexProject.provider,
            codexProject.sessionCount,
          );
          existing.hasCodexSessions = true;
          existing.lastActivity = latestActivity(
            existing.lastActivity,
            codexProject.lastActivity,
          );
          seenIdentityKeys.add(getProjectIdentityKey(projectPath));
          continue;
        }
        seenIdentityKeys.add(getProjectIdentityKey(projectPath));
        const project: Project = {
          ...withProviderSessionCounts(codexProject),
          id: encodeProjectId(projectPath),
          path: projectPath,
          name: getProjectName(projectPath),
          hasCodexSessions: true,
        };
        projects.push(project);
        projectsByIdentity.set(identity, project);
      }
    }

    // Merge manually added projects (from ProjectMetadataService)
    if (this.projectMetadataService) {
      const addedProjects = this.projectMetadataService.getAllProjects();
      for (const metadata of Object.values(addedProjects)) {
        const projectPath = canonicalizeProjectPath(metadata.path);
        if (this.isHiddenProjectPath(projectPath)) continue;
        // Skip if we've already seen this path from another source
        if (seenIdentityKeys.has(getProjectIdentityKey(projectPath))) continue;
        registrations?.set(getProjectIdentityKey(projectPath), projectPath);

        // Verify the directory still exists
        try {
          const stats = await stat(projectPath);
          if (!stats.isDirectory()) continue;
        } catch {
          // Directory no longer exists, skip it
          continue;
        }

        seenIdentityKeys.add(getProjectIdentityKey(projectPath));
        projects.push(this.registeredProject(projectPath, metadata.addedAt));
      }
    }

    // Fallback: if no projects were found from any source, include the user's
    // home directory so sessions can always be created even if detection is broken
    if (projects.length === 0) {
      const home = homedir();
      const encodedPath = claudeCwdProjectDirectory(home);
      projects.push({
        id: encodeProjectId(home),
        path: home,
        name: basename(home) || "Home",
        sessionCount: 0,
        sessionCountsByProvider: { claude: 0 },
        sessionDir: join(this.projectsDir, encodedPath),
        activeOwnedCount: 0,
        activeExternalCount: 0,
        lastActivity: null,
        provider: "claude",
      });
    }

    await enrichProjectPaths(projects, this.projectMetadataService);

    return projects;
  }

  async getProject(
    projectId: string,
    options?: GetProjectOptions,
  ): Promise<Project | null> {
    const snapshot =
      options?.allowStaleSnapshot && this.snapshot
        ? this.snapshot
        : await this.getSnapshot(false, projectId);
    await this.catalogProjects?.read();
    const native = (id: string) => {
      const base = this.projectFacts?.ready
        ? this.projectFacts.project(id)
        : projectInSnapshot(snapshot, id);
      return joinCatalogProject(
        base && catalogFileProject(base, this.catalogProjects),
        catalogProjectFor(this.catalogProjects, id),
        (path, activity) => this.registeredProject(path, activity),
      );
    };
    const own = native(projectId);
    const project = this.folding
      ? this.folding.foldInto(own, projectId as UrlProjectId, native)
      : own;
    return project && !this.isHiddenProjectPath(project.path)
      ? this.readProject(project)
      : null;
  }

  /** A folder filed under a project is shown or hidden with that project. */
  isHiddenProjectPath(projectPath: string): boolean {
    return (
      this.projectMetadataService?.isHiddenProjectPath(
        this.folding?.owningPath(projectPath) ?? projectPath,
      ) ?? false
    );
  }

  /** Whether a listed project is an unadded temporary folder after folding. */
  isUnaddedTemporaryProjectPath(projectPath: string): boolean {
    return (
      this.projectMetadataService?.isUnaddedTemporaryProjectPath(
        this.folding?.owningPath(projectPath) ?? projectPath,
      ) ?? false
    );
  }

  /**
   * Get a project by ID, or create a virtual project entry if the path exists on disk
   * but hasn't been used with Claude yet.
   *
   * This allows starting sessions in new directories without requiring prior Claude usage.
   */
  async getOrCreateProject(
    projectId: string,
    preferredProvider?: "claude" | "codex",
    options?: GetProjectOptions,
  ): Promise<Project | null> {
    let resolvedProjectId = projectId;

    // First check if project already exists
    const existing = await this.getProject(resolvedProjectId, options);
    if (existing) return existing;

    // Decode the projectId to get the path
    let projectPath: string;
    try {
      projectPath = decodeProjectId(resolvedProjectId as UrlProjectId);
    } catch {
      return null;
    }

    const canonicalProjectPath = canonicalizeProjectPath(projectPath);
    if (canonicalProjectPath !== projectPath) {
      const canonicalId = encodeProjectId(canonicalProjectPath);
      const canonicalProject = await this.getProject(canonicalId, options);
      if (canonicalProject) {
        return canonicalProject;
      }
      projectPath = canonicalProjectPath;
      resolvedProjectId = canonicalId;
    }

    // Validate path is absolute
    if (!isAbsolutePath(projectPath)) {
      return null;
    }

    // Detached workspaces are recreated on launch. Saved history can be
    // read even when the folder is unavailable.
    if (!options?.savedSession && !(await isLaunchablePath(projectPath)))
      return null;

    // Determine provider: use preferred if specified, otherwise check for Codex sessions
    let provider: ProviderName = preferredProvider ?? DEFAULT_PROVIDER;
    if (!preferredProvider) {
      // Check if Codex sessions exist for this path
      if (this.codexScanner) {
        const codexSessions =
          await this.codexScanner.getSessionsForProject(projectPath);
        if (codexSessions.length > 0) {
          provider = "codex";
        }
      }
    }

    // Create a virtual project entry
    // The session directory will be created by the SDK when the first session starts
    const encodedPath = claudeCwdProjectDirectory(projectPath);

    // Determine the session directory based on provider
    let sessionDir: string;
    if (provider === "codex") {
      sessionDir = CODEX_SESSIONS_DIR;
    } else {
      sessionDir = join(this.projectsDir, encodedPath);
    }

    return this.readProject({
      id: resolvedProjectId as UrlProjectId,
      path: projectPath,
      name: getProjectName(projectPath),
      sessionCount: 0,
      sessionCountsByProvider: { [provider]: 0 },
      sessionDir,
      activeOwnedCount: 0,
      activeExternalCount: 0,
      lastActivity: null,
      provider,
    });
  }

  /**
   * Find a project by matching the session directory suffix.
   *
   * This is used by ExternalSessionTracker which extracts the directory-based
   * project identifier from file paths (e.g., "-home-user-project" or
   * "hostname/-home-user-project") rather than the base64url-encoded projectId.
   */
  async getProjectBySessionDirSuffix(
    dirSuffix: string,
  ): Promise<Project | null> {
    const snapshot = await this.getSnapshot();
    const normalizedSuffix = this.normalizeDirSuffix(dirSuffix);
    const project = snapshot.bySessionDirSuffix.get(normalizedSuffix);
    return project ? this.readProject(project) : null;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.retainedTimer) clearTimeout(this.retainedTimer);
    this.retainedTimer = null;
    this.unsubscribeEventBus?.();
    this.unsubscribeEventBus = null;
    await this.projectFacts?.dispose();
    await this.retainedRefresh;
    await Promise.allSettled([
      this.inFlightScan?.promise,
      this.claudeDiscovery,
    ]);
    this.claudeDirectories = null;
    this.changedClaudeDirectories.clear();
    this.pendingSnapshotSave = null;
    await this.snapshotSavePromise;
  }

  /** Reconcile changed Claude directories without rereading unrelated projects. */
  private async readClaudeDirectories(): Promise<
    Map<string, ClaudeProjectDirectory>
  > {
    if (this.disposed) throw new Error("Project scanner is disposed");
    if (this.claudeDiscovery !== null) {
      await this.claudeDiscovery;
      return this.readClaudeDirectories();
    }
    if (this.claudeDirectories && this.changedClaudeDirectories.size === 0) {
      return this.claudeDirectories;
    }
    const epoch = this.claudeDiscoveryEpoch;
    const accepted = this.claudeDirectories;
    const changed = [...this.changedClaudeDirectories];
    this.changedClaudeDirectories.clear();
    const work = (async () => {
      const next = new Map(accepted);
      const directories = accepted
        ? changed
        : await this.listClaudeDirectories();
      for (
        let i = 0;
        i < directories.length;
        i += CLAUDE_PROJECT_SCAN_BATCH_SIZE
      ) {
        const batch = directories.slice(i, i + CLAUDE_PROJECT_SCAN_BATCH_SIZE);
        const rows = await Promise.all(
          batch.map(async (dir) => ({
            dir,
            info: await this.getProjectDirInfo(dir),
          })),
        );
        for (const { dir, info } of rows) {
          if (info) next.set(dir, info);
          else next.delete(dir);
        }
      }
      if (!this.disposed && this.claudeDiscoveryEpoch === epoch) {
        this.claudeDirectories = next;
      }
      return next;
    })();
    this.claudeDiscovery = work;
    try {
      return await work;
    } catch (error) {
      if (this.claudeDiscoveryEpoch === epoch) {
        for (const dir of changed) this.changedClaudeDirectories.add(dir);
      }
      throw error;
    } finally {
      if (this.claudeDiscovery === work) this.claudeDiscovery = null;
    }
  }

  private async listClaudeDirectories(): Promise<string[]> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.projectsDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const directories: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = join(this.projectsDir, entry.name);
      if (entry.name.startsWith("-") || /^[a-zA-Z]--/.test(entry.name)) {
        directories.push(dir);
      } else {
        try {
          const children = await readdir(dir, { withFileTypes: true });
          for (const child of children) {
            if (child.isDirectory()) directories.push(join(dir, child.name));
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
    return directories;
  }

  private getProjectDirInfo = readClaudeProjectDirectory;
}
