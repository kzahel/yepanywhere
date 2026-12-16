export type SafeRestartStatus = "idle" | "scheduled" | "restarting";

export type SafeRestartBlockerType =
  | "active-sessions"
  | "session-queue"
  | "stale-dependencies"
  | "reload-preflight";

export interface DevReloadFailure {
  ok: false;
  code: string;
  error: string;
  hint: string;
}

export interface DevDependencyDrift {
  issues: {
    kind:
      | "missing-lockfile"
      | "unreadable-lockfile"
      | "importer"
      | "manifest-specifiers"
      | "unreadable-manifest"
      | "overrides"
      | "patchedDependencies";
    path: string;
    importer?: string;
  }[];
  error: string;
  hint: string;
}

export interface DevManualRestartNotice {
  components: ("wrapper" | "provider-host")[];
  ownership: "wrapper" | "external";
}

export interface DevManualRestartChangedEvent {
  type: "dev-manual-restart-changed";
  manualRestartNotice: DevManualRestartNotice | null;
  timestamp: string;
}

export interface SafeRestartBlocker {
  type: SafeRestartBlockerType;
  count: number;
}

export type SafeRestartPreservedWorkType = "recovered-session-queue";

export interface SafeRestartPreservedWork {
  type: SafeRestartPreservedWorkType;
  count: number;
}

export interface SafeRestartState {
  status: SafeRestartStatus;
  blockers: SafeRestartBlocker[];
  reloadFailure?: DevReloadFailure;
  preserved?: SafeRestartPreservedWork[];
  canRestartNow: boolean;
  scheduledAt?: string;
  updatedAt: string;
}

export interface SafeRestartChangedEvent {
  type: "safe-restart-changed";
  state: SafeRestartState;
  timestamp: string;
}
