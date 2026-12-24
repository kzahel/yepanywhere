import { stat } from "node:fs/promises";
import {
  isYaSessionId,
  type PermissionMode,
  type ProviderName,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { SessionMetadataService } from "../metadata/index.js";
import {
  PROVIDER_HOST_FEATURE,
  providerHostHasFeature,
} from "../sdk/providers/provider-host-features.js";
import {
  getActiveProviderHostId,
  getSessionProviderHostId,
  isSessionOnDrainingProviderHost,
  verifyCrossHostLaunchOwnership,
} from "../sdk/providers/provider-host-pool.js";
import { ProviderMemoryBudget } from "../sdk/providers/provider-memory-budget.mjs";
import { getProviderHostStatus } from "../sdk/providers/provider-runtime-host.js";
import { assertProviderSupported } from "../sdk/providers/unsupported-provider.js";
import type {
  AgentProvider,
  ProviderSessionSource,
} from "../sdk/providers/types.js";
import type { AgentAuthRouter } from "../services/AgentAuthRouter.js";
import { isSlashCommandSubmission } from "../sdk/slashCommandEmulation.js";
import type { UserMessage } from "../sdk/types.js";
import { hasOtherInputPreparation } from "./input-preparation.js";
import { launchAdmissionTier } from "./launch-admission-tier.js";
import type { Process } from "./Process.js";
import type { SessionActivationCoordinator } from "./SessionActivationCoordinator.js";
import type { WorkerQueue } from "./WorkerQueue.js";
import type { ModelSettings } from "./model-settings.js";

/**
 * Providers whose retention reports every kind of background work. Codex
 * background terminals never retain, so an idle Codex worker may hold work
 * that a relaunch would lose.
 */
const MIGRATABLE_PROVIDERS: ReadonlySet<ProviderName> = new Set<ProviderName>([
  "claude",
  "claude-gateway",
  "claude-ollama",
  "antigravity",
]);

/** Host features a relaunch may need; without them it fails after the abort. */
const RELAUNCH_HOST_FEATURES = [
  PROVIDER_HOST_FEATURE.nativeBinding,
  PROVIDER_HOST_FEATURE.bootInstructions,
  PROVIDER_HOST_FEATURE.agentApiRevocation,
  PROVIDER_HOST_FEATURE.agentApiManagement,
  PROVIDER_HOST_FEATURE.admissionTiers,
];

export interface DrainingHostTransitionOptions {
  processes: ReadonlyMap<string, Process>;
  /** 0 = unlimited. */
  maxWorkers: number;
  queue: Pick<WorkerQueue, "isEmpty">;
  activation: Pick<
    SessionActivationCoordinator,
    "hasActivation" | "relaunchSettings" | "settleStoppingProcessLaunchSettings"
  >;
  metadata: SessionMetadataService | undefined;
  resolveProvider(name: ProviderName): AgentProvider | null;
  resolveNativeSessionSource:
    | ((
        sessionId: string,
        projectPath: string,
        provider: ProviderName,
      ) => Promise<ProviderSessionSource>)
    | undefined;
  router: Pick<AgentAuthRouter, "validateSessionSettings"> | undefined;
  unregisterProcess(process: Process): void;
  memory?: Pick<ProviderMemoryBudget, "reserve">;
}

export interface DrainingHostTurn {
  process: Process;
  projectPath: string;
  message: UserMessage;
  /** What the sender asked for, before stored settings are merged in. */
  requested: ModelSettings | undefined;
}

type Relaunch<T> = (
  permissionMode: PermissionMode,
  modelSettings: ModelSettings,
) => Promise<T>;

type Preflight =
  | { skipped: string }
  | { skipped?: undefined; release: (started?: boolean) => void };

/**
 * Moves a verified-idle session off a draining provider host when its next
 * turn arrives, by stopping its worker and resuming on the active host.
 * Moving is only an optimization: any doubt before the stop leaves the turn
 * to the worker that is already running.
 */
export class DrainingHostTransition {
  private readonly migratingSessions = new Map<string, Promise<void>>();
  private readonly memory: Pick<ProviderMemoryBudget, "reserve">;

  constructor(private readonly options: DrainingHostTransitionOptions) {
    this.memory = options.memory ?? new ProviderMemoryBudget();
  }

  /** Run `deliver` once no migration of this session is in progress. */
  afterMigration<T>(sessionId: string, deliver: () => Promise<T>): Promise<T> {
    const migration = this.migratingSessions.get(sessionId);
    if (!migration) return deliver();
    return migration.then(() => this.afterMigration(sessionId, deliver));
  }

  /**
   * Stop the turn's worker and `relaunch` it with the turn. Returns undefined,
   * with the worker untouched, when the turn belongs to that worker instead.
   * Rejects when the stop cannot be verified; the worker then stays registered
   * and fenced, because a second one could run beside it.
   */
  async migrate<T>(
    turn: DrainingHostTurn,
    relaunch: Relaunch<T>,
  ): Promise<{ result: T } | undefined> {
    const { sessionId } = turn.process;
    if (this.migratingSessions.has(sessionId) || !this.isMovable(turn))
      return undefined;
    const attempt = this.migrateMovable(turn, relaunch);
    const settled = attempt
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => this.migratingSessions.delete(sessionId));
    this.migratingSessions.set(sessionId, settled);
    return attempt;
  }

  private async migrateMovable<T>(
    turn: DrainingHostTurn,
    relaunch: Relaunch<T>,
  ): Promise<{ result: T } | undefined> {
    const { process } = turn;
    const context = {
      sessionId: process.sessionId,
      processId: process.id,
      fromHostId: getSessionProviderHostId(process.sessionId),
      toHostId: getActiveProviderHostId(),
      provider: process.provider,
    };
    const skip = (reason: string) => {
      getLogger().debug(
        { event: "draining_host_idle_transition_skipped", ...context, reason },
        "Delivering to the session's worker on the draining provider host",
      );
      return undefined;
    };
    const preflight = await this.preflight(turn).catch((error: unknown) => ({
      skipped: error instanceof Error ? error.message : String(error),
    }));
    if (preflight.skipped !== undefined) return skip(preflight.skipped);

    let relaunched = false;
    try {
      // Nothing may await between this check and the fence: input that arrives
      // earlier is seen here, and input that arrives later is refused.
      if (
        !this.isMovable(turn) ||
        !this.hasWorkerCapacity() ||
        getSessionProviderHostId(process.sessionId) !== context.fromHostId ||
        getActiveProviderHostId() !== context.toHostId
      )
        return skip("session or hosts changed during preflight");
      const settings = this.options.activation.relaunchSettings(process, {
        globalInstructions: turn.requested?.globalInstructions,
        admissionTier: turn.requested?.admissionTier,
      });
      const { permissionMode } = process;
      getLogger().info(
        { event: "draining_host_idle_transition", ...context },
        "Moving an idle session to the active provider host for its next turn",
      );
      process.viewerLifecycle.beginTeardownVerification();
      await process.abort();
      await this.options.activation.settleStoppingProcessLaunchSettings(
        process,
      );
      this.options.unregisterProcess(process);
      const result = await relaunch(permissionMode, settings);
      relaunched = true;
      return { result };
    } finally {
      preflight.release(relaunched);
    }
  }

  /** The synchronous conditions, checked before and after the preflight. */
  private isMovable({ process, message, requested }: DrainingHostTurn) {
    const { sessionId } = process;
    if (
      !isSessionOnDrainingProviderHost(sessionId) ||
      !MIGRATABLE_PROVIDERS.has(process.provider) ||
      // Without settings the sender cannot supply the global instructions a
      // new worker needs, and the running worker already has them.
      !requested ||
      requested.resumeMode === "compact-first" ||
      message.queuedCompact ||
      isSlashCommandSubmission(message.text)
    )
      return false;
    const { queueDepth, deferredQueueDepth, derivedStatus } =
      process.getLivenessSnapshot();
    return (
      process.state.type === "idle" &&
      derivedStatus === "verified-idle" &&
      !process.isTerminated &&
      queueDepth === 0 &&
      deferredQueueDepth === 0 &&
      !process.queuedCompactionBlocksInput &&
      !process.configurationHeld &&
      !process.isRetainingProviderWork() &&
      !process.viewerLifecycle.hasUnverifiedProviderOwnership &&
      !process.viewerLifecycle.isDetachingForServerReload &&
      !hasOtherInputPreparation(process) &&
      !this.options.activation.hasActivation(sessionId)
    );
  }

  /**
   * Whether stopping this worker leaves its slot for the relaunch. A waiting
   * launch would take the slot of a full pool first.
   */
  private hasWorkerCapacity(): boolean {
    const { maxWorkers, processes, queue } = this.options;
    return (
      maxWorkers <= 0 ||
      processes.size < maxWorkers ||
      (processes.size === maxWorkers && queue.isEmpty)
    );
  }

  /** Everything that could refuse the relaunch after the worker is gone. */
  private async preflight(turn: DrainingHostTurn): Promise<Preflight> {
    const { process, projectPath } = turn;
    const provider = this.options.resolveProvider(process.provider);
    if (provider?.runtimeOwner !== "host")
      return { skipped: "provider is not hosted" };
    assertProviderSupported(provider.name);
    if (!this.isStartupSettled(process.sessionId))
      return { skipped: "saved creation is not settled" };
    if (!this.hasWorkerCapacity())
      return { skipped: "no worker capacity for a relaunch" };
    const target = getActiveProviderHostId();
    if (!target) return { skipped: "no active provider host" };
    const [folder, installed, hasSource, status] = await Promise.all([
      stat(projectPath),
      provider.isInstalled(),
      this.hasExactNativeSource(process.sessionId, projectPath, provider),
      getProviderHostStatus(),
      this.assertRouterReady(process),
      verifyCrossHostLaunchOwnership(target),
    ]);
    if (!folder.isDirectory())
      return { skipped: "project folder is unavailable" };
    if (!installed) return { skipped: "provider is not installed" };
    if (!hasSource) return { skipped: "no exact native source to resume" };
    if (status.retired === true || status.shuttingDown === true)
      return { skipped: "active host is retiring" };
    if (
      !RELAUNCH_HOST_FEATURES.every((feature) =>
        providerHostHasFeature(status, feature),
      )
    )
      return { skipped: "active host lacks a feature a relaunch needs" };
    return { release: await this.reserveMemory(turn) };
  }

  /** A creation is resumable only once its provider owns the first input. */
  private isStartupSettled(sessionId: string): boolean {
    if (!isYaSessionId(sessionId)) return true;
    const store = this.options.metadata?.creations;
    const saved = store?.getForSession(sessionId);
    if (!store || !saved) return true;
    const { state, delivery } = store.assertCurrent(saved.attempt).attempt;
    return (
      !saved.deleted &&
      state === "bound" &&
      (delivery === "consumed" || !!saved.request?.intent)
    );
  }

  /**
   * Whether a cold resume would find this session's own transcript. The live
   * runtime can stand in for a missing source, but not once it is stopped.
   */
  private async hasExactNativeSource(
    sessionId: string,
    projectPath: string,
    provider: AgentProvider,
  ): Promise<boolean> {
    const stored = isYaSessionId(sessionId)
      ? this.options.metadata?.identities?.resolveYa(sessionId)
      : undefined;
    if (stored && !stored.native) return false;
    const expected = stored?.native ?? undefined;
    if (!provider.supportsNativeResumeSource)
      return !expected || String(expected.id) === sessionId;
    const source = await this.options.resolveNativeSessionSource?.(
      sessionId,
      projectPath,
      provider.name,
    );
    if (!source) return false;
    return expected
      ? source.native.id === expected.id &&
          source.native.family === expected.family &&
          source.native.storageScope === expected.storageScope
      : String(source.native.id) === sessionId;
  }

  /** Rejects unless a routed session's pinned account can serve a relaunch. */
  private async assertRouterReady(process: Process): Promise<void> {
    const { sessionId, model, thinking, effort, serviceTier } = process;
    const { metadata, router } = this.options;
    if (!metadata?.getMetadata(sessionId)?.routerBinding) return;
    if (!router) throw new Error("Router integration unavailable");
    await router.validateSessionSettings(sessionId, model, {
      thinking,
      effort,
      serviceTier,
    });
  }

  /**
   * Refuses when the active host would refuse the launch. The host makes its
   * own reservation later; holding this one until then stops several sessions
   * from migrating into the same free memory.
   */
  private reserveMemory({ process, message, requested }: DrainingHostTurn) {
    return this.memory.reserve(
      process.provider,
      () => {
        const active = getActiveProviderHostId();
        return [...this.options.processes.values()]
          .filter(
            (other) => getSessionProviderHostId(other.sessionId) === active,
          )
          .map((other) => ({ provider: other.provider, pid: other.pid }));
      },
      { admissionTier: launchAdmissionTier(requested, message) },
    );
  }
}
