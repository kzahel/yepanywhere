import { randomUUID } from "node:crypto";
import type * as fs from "node:fs";
import type {
  GitWorkingTreeFile,
  GitWorktreeCoverage,
  GitWorktreeDirectory,
  GitWorktreeSubscriptionEvent,
  UrlProjectId,
} from "@yep-anywhere/shared";
import type {
  GitMetadataPaths,
  GitMetadataWatchSpec,
} from "./projectWorktreeGitMetadata.js";
import {
  createProjectWorktreeInventory,
  type ProjectWorktreeInventory,
} from "./projectWorktreeProjection.js";

export interface Subscriber {
  coverage: GitWorktreeCoverage;
  listener: (event: GitWorktreeSubscriptionEvent) => void;
  ready: boolean;
  projectedFiles: Map<string, GitWorkingTreeFile>;
  projectedDirectories: Map<string, GitWorktreeDirectory> | null;
}

interface WatchedDirectory {
  watcher: fs.FSWatcher;
}

interface WatchedGitMetadata extends WatchedDirectory {
  spec: GitMetadataWatchSpec;
}

export type ReconciliationMode = "full" | "fingerprint";

export interface ProjectState {
  projectId: UrlProjectId;
  projectPath: string;
  epoch: string;
  sequence: number;
  inventory: ProjectWorktreeInventory;
  subscribers: Map<number, Subscriber>;
  watchers: Map<string, WatchedDirectory>;
  watchComplete: boolean;
  watchersNeedFullSync: boolean;
  gitMetadata: GitMetadataPaths | null;
  gitMetadataWatchers: Map<string, WatchedGitMetadata>;
  gitMetadataWatchComplete: boolean;
  gitMetadataProbeNeeded: boolean;
  gitMetadataWatchSyncNeeded: boolean;
  gitMetadataFingerprint: string | null;
  fingerprintPromise: Promise<void> | null;
  initialized: boolean;
  activationPromise: Promise<void> | null;
  refreshPromise: Promise<void> | null;
  refreshQueued: boolean;
  /** A scan failed; reconcile on the clock until one succeeds again. */
  reconciliationRecoveryNeeded: boolean;
  watchSyncPromise: Promise<void> | null;
  watchSyncQueued: boolean;
  watchSyncNeedsRefresh: boolean;
  watchSyncFull: boolean;
  pendingPaths: Set<string>;
  pendingWatchPaths: Set<string>;
  debounceTimer: NodeJS.Timeout | null;
  deadlineTimer: NodeJS.Timeout | null;
  pollTimer: NodeJS.Timeout | null;
  pollMode: ReconciliationMode | null;
  lastUsedAt: number;
}

export function createProjectState(
  projectId: UrlProjectId,
  projectPath: string,
): ProjectState {
  return {
    projectId,
    projectPath,
    epoch: randomUUID(),
    sequence: 0,
    inventory: createProjectWorktreeInventory(),
    subscribers: new Map(),
    watchers: new Map(),
    watchComplete: false,
    watchersNeedFullSync: true,
    gitMetadata: null,
    gitMetadataWatchers: new Map(),
    gitMetadataWatchComplete: false,
    gitMetadataProbeNeeded: true,
    gitMetadataWatchSyncNeeded: true,
    gitMetadataFingerprint: null,
    fingerprintPromise: null,
    initialized: false,
    activationPromise: null,
    refreshPromise: null,
    refreshQueued: false,
    reconciliationRecoveryNeeded: false,
    watchSyncPromise: null,
    watchSyncQueued: false,
    watchSyncNeedsRefresh: false,
    watchSyncFull: false,
    pendingPaths: new Set(),
    pendingWatchPaths: new Set(),
    debounceTimer: null,
    deadlineTimer: null,
    pollTimer: null,
    pollMode: null,
    lastUsedAt: Date.now(),
  };
}

export function closeGitMetadataWatchers(state: ProjectState): void {
  for (const watched of state.gitMetadataWatchers.values()) {
    watched.watcher.close();
  }
  state.gitMetadataWatchers.clear();
}
