import * as fs from "node:fs";
import * as path from "node:path";
import type {
  PermissionRules,
  ProjectQueueDispatchState,
} from "@yep-anywhere/shared";
import { retryWindowsFileContention } from "../utils/windows-file-contention.js";
import type { Process } from "../supervisor/Process.js";
import type { ProjectQueueService } from "./ProjectQueueService.js";
import type { SessionQueuePersistenceService } from "./SessionQueuePersistenceService.js";

const MAX_HANDOFF_AGE_MS = 5 * 60_000;
const FILE_NAME = "queue-restart-handoff.json";

type ProcessIdentityModule = Pick<
  typeof import("../../../../scripts/provider-process-identity.mjs"),
  "isSameProviderProcess" | "readProcessStartTimeAsync"
>;
let windowsIdentityModule: Promise<ProcessIdentityModule | null> | undefined;

function loadWindowsIdentity(): Promise<ProcessIdentityModule | null> {
  if (process.platform !== "win32" || process.versions.bun)
    return Promise.resolve(null);
  if (!windowsIdentityModule) {
    const script = new URL(
      "../../../../scripts/provider-process-identity.mjs",
      import.meta.url,
    );
    // Only look for checkout scripts from the workspace server package.
    windowsIdentityModule =
      /\/packages\/server\/(?:src|dist)\/services\/QueueRestartHandoff\.[jt]s$/.test(
        import.meta.url,
      ) && fs.existsSync(script)
        ? import(script.href)
        : Promise.resolve(null);
  }
  return windowsIdentityModule;
}

async function captureControllerStartTime(): Promise<string | undefined> {
  try {
    const identity = await loadWindowsIdentity();
    return (
      (await identity?.readProcessStartTimeAsync(process.pid)) ?? undefined
    );
  } catch (error) {
    console.warn(
      "[QueueRestart] Could not capture controller identity:",
      error,
    );
    return undefined;
  }
}

export interface QueueRestartRecord {
  version: 1;
  pid: number;
  pidStartTime?: string;
  serverGeneration?: string;
  createdAt: number;
  projectPause: ProjectQueueDispatchState;
  resumeProjectQueue: boolean;
  patientIds: string[];
  sessionPermissions: [string, PermissionRules | null][];
}

type QueueOwner = Pick<
  Process,
  "sessionId" | "getDeferredQueueSummary" | "permissions" | "unansweredQueueIds"
>;

/** One-use permission to continue waiting work after an orderly owner handoff. */
export class QueueRestartHandoff {
  private readonly filePath: string;
  private readonly pendingPidStartTime: Promise<string | undefined> | undefined;
  private pidStartTime: string | undefined;
  // Bounded by live patient backlog; cleared when scheduling is cancelled.
  private readonly scheduledPatientIds = new Set<string>();
  private readonly blockedPatientIds = new Set<string>();
  private readonly sessionPermissions = new Map<
    string,
    PermissionRules | null
  >();
  // Fixed snapshot from one consumed handoff; never grows after startup.
  private readonly restoredPermissions = new Map<
    string,
    PermissionRules | null
  >();
  private drainProjects: (() => void | Promise<void>) | undefined;
  private scheduledProjectPause: string | undefined;
  private pending:
    | Pick<
        QueueRestartRecord,
        | "resumeProjectQueue"
        | "projectPause"
        | "patientIds"
        | "sessionPermissions"
      >
    | undefined;

  constructor(
    dataDir: string,
    private readonly projects: ProjectQueueService,
    private readonly sessions: SessionQueuePersistenceService,
  ) {
    this.filePath = path.join(dataDir, FILE_NAME);
    if (
      process.platform === "win32" &&
      !process.versions.bun &&
      process.env.YEP_DEV_WRAPPER_PORT
    ) {
      this.pendingPidStartTime = captureControllerStartTime();
    }
  }

  /** Consume before startup can fail; a failed generation cannot reuse it. */
  async consume(): Promise<QueueRestartRecord | undefined> {
    try {
      const content = fs.readFileSync(this.filePath, "utf8");
      retryWindowsFileContention(() => fs.unlinkSync(this.filePath));
      const value = JSON.parse(content) as QueueRestartRecord;
      const age = Date.now() - value.createdAt;
      if (
        value.version !== 1 ||
        !Number.isInteger(value.pid) ||
        value.pid <= 0 ||
        !Number.isFinite(age) ||
        age < 0 ||
        age > MAX_HANDOFF_AGE_MS ||
        typeof value.resumeProjectQueue !== "boolean" ||
        !Array.isArray(value.sessionPermissions) ||
        !value.sessionPermissions.every(validPermissionSnapshot) ||
        !Array.isArray(value.patientIds) ||
        !value.patientIds.every((id) => typeof id === "string") ||
        (value.projectPause?.status !== "running" &&
          !(
            value.projectPause?.status === "paused" &&
            (value.projectPause.reason === "restart" ||
              value.projectPause.reason === "manual") &&
            typeof value.projectPause.pausedAt === "string"
          ))
      )
        return undefined;
      if (!(await priorControllerExited(value))) return undefined;
      for (const [id, rules] of value.sessionPermissions)
        this.restoredPermissions.set(id, rules);
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error("[QueueRestart] Could not consume queue handoff:", error);
      }
      return undefined;
    }
  }

  rememberPatientQueues(owners: QueueOwner[] = []): void {
    const items = this.sessions.list();
    const queuedSessions = new Set([
      ...items.map((item) => item.sessionId),
      ...owners.map((owner) => owner.sessionId),
    ]);
    for (const item of this.projects.listAll()) {
      if (item.target.type === "existing-session")
        queuedSessions.add(item.target.sessionId);
    }
    // A still-cold Project Queue target can outlive several orderly restarts.
    for (const id of queuedSessions) {
      if (
        !this.sessionPermissions.has(id) &&
        this.restoredPermissions.has(id)
      ) {
        this.sessionPermissions.set(id, this.restoredPermissions.get(id)!);
      }
    }
    for (const owner of owners) {
      if (queuedSessions.has(owner.sessionId)) {
        this.sessionPermissions.set(
          owner.sessionId,
          owner.permissions ? structuredClone(owner.permissions) : null,
        );
      }
    }
    for (const id of this.sessionPermissions.keys()) {
      if (!queuedSessions.has(id)) this.sessionPermissions.delete(id);
    }
    const blockedSessions = new Set(
      owners
        .filter((owner) =>
          owner
            .getDeferredQueueSummary()
            .some((row) => row.compactionGate !== undefined),
        )
        .map((owner) => owner.sessionId),
    );
    // The surviving turn may have taken these, so they never replay by themselves.
    const unanswered = new Set(
      owners.flatMap(({ unansweredQueueIds }) => unansweredQueueIds),
    );
    for (const item of items) {
      if (blockedSessions.has(item.sessionId) || unanswered.has(item.id)) {
        this.blockedPatientIds.add(item.id);
        this.scheduledPatientIds.delete(item.id);
      } else if (
        item.kind === "patient" &&
        item.status === "queued" &&
        !this.blockedPatientIds.has(item.id)
      ) {
        this.scheduledPatientIds.add(item.id);
      }
    }
    const retained = new Set(items.map((item) => item.id));
    for (const ids of [this.scheduledPatientIds, this.blockedPatientIds]) {
      for (const id of ids) if (!retained.has(id)) ids.delete(id);
    }
  }

  permissionRulesForSession(
    sessionId: string,
    live: Pick<Process, "permissions"> | undefined,
  ): PermissionRules | undefined {
    return live
      ? live.permissions
      : (this.restoredPermissions.get(sessionId) ?? undefined);
  }

  async pauseProjectQueue(): Promise<boolean> {
    if (
      this.projects.listAll().length === 0 ||
      this.projects.isDispatchPaused()
    )
      return false;
    const paused = await this.projects.pauseDispatch("restart");
    if (paused.status === "paused")
      this.scheduledProjectPause = paused.pausedAt;
    return true;
  }

  forgetPreservedPatients(): void {
    this.scheduledPatientIds.clear();
    this.blockedPatientIds.clear();
    this.sessionPermissions.clear();
  }

  async cancelScheduledRestart(): Promise<void> {
    const state = this.projects.getDispatchState();
    if (
      state.status === "paused" &&
      state.reason === "restart" &&
      state.pausedAt === this.scheduledProjectPause
    ) {
      await this.projects.resumeDispatch();
    }
    this.scheduledProjectPause = undefined;
    this.scheduledPatientIds.clear();
  }

  setProjectQueueDrain(drain: () => void | Promise<void>): void {
    this.drainProjects = drain;
  }

  /** Called only after admission closes, before providers detach or stop. */
  async prepare(owners: QueueOwner[] = []): Promise<void> {
    this.rememberPatientQueues(owners);
    const previous = this.projects.getDispatchState();
    const resumeProjectQueue =
      previous.status === "running" ||
      (previous.reason === "restart" &&
        previous.pausedAt === this.scheduledProjectPause);
    if (previous.status === "running" && this.projects.listAll().length > 0) {
      await this.projects.pauseDispatch("restart");
    }
    await this.drainProjects?.();
    this.pidStartTime = await this.pendingPidStartTime;
    this.pending = {
      resumeProjectQueue,
      projectPause: this.projects.getDispatchState(),
      patientIds: [...this.scheduledPatientIds],
      sessionPermissions: [...this.sessionPermissions],
    };
  }

  /** Synchronous final step immediately before process.exit, after verified cleanup. */
  commit(): void {
    if (!this.pending) return;
    const waiting = new Set(
      this.sessions
        .list()
        .filter((item) => item.kind === "patient" && item.status !== "claimed")
        .map((item) => item.id),
    );
    const record: QueueRestartRecord = {
      ...this.pending,
      sessionPermissions: [
        ...new Map([
          ...this.pending.sessionPermissions,
          ...this.sessionPermissions,
        ]),
      ],
      patientIds: this.pending.patientIds.filter(
        (id) => waiting.has(id) && !this.blockedPatientIds.has(id),
      ),
      version: 1,
      pid: process.pid,
      pidStartTime: this.pidStartTime,
      serverGeneration: process.env.YEP_SERVER_GENERATION?.trim() || undefined,
      createdAt: Date.now(),
    };
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
      retryWindowsFileContention(() => fs.renameSync(temporary, this.filePath));
    } catch (error) {
      console.error("[QueueRestart] Could not preserve queue handoff:", error);
    } finally {
      try {
        retryWindowsFileContention(() => fs.rmSync(temporary, { force: true }));
      } catch (error) {
        console.error(
          "[QueueRestart] Could not remove temporary handoff:",
          error,
        );
      }
    }
  }
}

async function priorControllerExited(
  record: QueueRestartRecord,
): Promise<boolean> {
  const { pid, pidStartTime } = record;
  if (process.platform === "win32" && pidStartTime !== undefined) {
    if (
      typeof pidStartTime !== "string" ||
      !/^win32:(?:0|[1-9][0-9]{0,19})$/.test(pidStartTime) ||
      BigInt(pidStartTime.slice(6)) > 0xffffffffffffffffn
    )
      return false;
    const identity = await loadWindowsIdentity();
    if (identity)
      return !(await identity.isSameProviderProcess({
        pid,
        startTime: pidStartTime,
      }));
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function validPermissionSnapshot(value: unknown): boolean {
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== "string"
  )
    return false;
  const rules = value[1];
  if (rules === null) return true;
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) return false;
  return Object.entries(rules).every(
    ([key, patterns]) =>
      (key === "allow" || key === "deny") &&
      Array.isArray(patterns) &&
      patterns.every((pattern) => typeof pattern === "string"),
  );
}
