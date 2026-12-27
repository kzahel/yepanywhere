import { getLogger } from "../logging/logger.js";
import {
  parseCreationRuntimeIdentity,
  sameCreationRuntimeIdentity,
} from "../sdk/providers/creation-runtime-identity.js";
import {
  ProviderHostOutdated,
  assertHostedCreationSupport,
  isProviderRuntimeHostAvailable,
  listHostedProviderRuntimes,
} from "../sdk/providers/provider-runtime-host.js";
import type {
  AgentProvider,
  StartSessionOptions,
} from "../sdk/providers/types.js";
import { assertProviderSupported } from "../sdk/providers/unsupported-provider.js";
import type { PermissionMode, UserMessage } from "../sdk/types.js";
import {
  SessionCreationCapacityError,
  SessionCreationConflict,
  StaleCreationAttempt,
  type CreationAttemptFence,
  type CreationContext,
  type SavedSessionCreation,
} from "../sessions/SessionCreationStore.js";
import type { NativeSessionNamespace } from "../sessions/SessionIdentityStore.js";
import { creationProcessIdentity } from "../sessions/creation-process-identity.js";
import type { AuthorizeSessionCreation } from "../sessions/session-creation-authority.js";
import { snapshotCreationInput } from "../sessions/session-creation-input.js";
import { snapshotCreationLaunch } from "../sessions/session-creation-launch.js";
import type { ManagedProcessIdentity, Process } from "./Process.js";
import type { ProviderSessionLauncher } from "./ProviderSessionLauncher.js";
import { requiresRetainedScopedRuntime } from "./SessionActivationCoordinator.js";
import {
  isQueueFullError,
  type QueuedResponse,
  type SessionStartedCallback,
  type WorkerQueue,
} from "./WorkerQueue.js";
import { creationAdmissionTier } from "./launch-admission-tier.js";
import type { ModelSettings } from "./model-settings.js";
import { resolvePromptSuggestionMode } from "./prompt-suggestion-launch.js";
import {
  assertSavedProviderLaunch,
  assertSavedProviderReady,
  prepareProviderSessionSandbox,
  recordKnownProviderRefusal,
  resolveSavedCreationNamespace,
} from "./provider-launch-admission.js";
import {
  SessionMessageRejectedError,
  apiIdleTimeout,
  type ManagedProviderLaunch,
  type QueueFullResponse,
  type SessionLaunchOptions,
} from "./session-launch-contract.js";
import { authorizeInWorktree } from "./creation-worktree.js";
import {
  newSessionSandboxOptions,
  type SessionSandboxHost,
} from "./settled-session-launch.js";
import type { SupervisorOptions } from "./supervisor-options.js";
import {
  isYaSessionId,
  nativeSessionRef,
  parseNativeSessionId,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

export interface SupervisorCreationHost
  extends SessionSandboxHost,
    Pick<SupervisorOptions, "creationAttachments"> {
  processes: ReadonlyMap<string, Process>;
  workerQueue: WorkerQueue;
  /** 0 = unlimited. */
  maxWorkers: number;
  defaultPermissionMode: PermissionMode;
  resolveProvider(modelSettings?: ModelSettings): AgentProvider | null;
  startProviderSession: ProviderSessionLauncher["startProviderSession"];
  findPreemptableWorker(): Process | undefined;
  preemptWorker(process: Process): Promise<void>;
  emitWorkerActivity(): void;
  processQueue(): Promise<void>;
}

interface AdmittedSessionLaunch {
  projectId: UrlProjectId;
  projectPath: string;
  message: UserMessage;
  permissionMode: PermissionMode | undefined;
  modelSettings: ModelSettings | undefined;
  provider: AgentProvider;
  launchOptions: SessionLaunchOptions;
  creation: NonNullable<SessionLaunchOptions["creation"]>;
}

/** Run an immediate launch's `onStarted`, as the worker queue does. */
export async function notifyImmediateStart(
  launchOptions: SessionLaunchOptions | undefined,
  process: Process,
  projectId: UrlProjectId,
): Promise<void> {
  try {
    await launchOptions?.onStarted?.(process.sessionId, process);
  } catch (error) {
    getLogger().warn(
      {
        event: "session_started_callback_failed",
        sessionId: process.sessionId,
        projectId,
        error: error instanceof Error ? error.message : String(error),
      },
      "Session started but its one-shot association callback failed",
    );
  }
}

/**
 * Owns saved session creations: admission of the intent, one dispatch per
 * attempt, the hosted runtime that may outlive this server, and the failure
 * record of an attempt that did not start.
 */
export class SavedCreationDispatcher {
  // Admission-result coalescing only; entries leave when that invocation settles.
  // Immutable operation intent fixes the result type for any attempt key.
  private readonly savedStarts = new Map<string, Promise<unknown>>();
  private readonly creationAdmissions = new Map<
    string,
    { fingerprint: string; promise: Promise<SavedSessionCreation> }
  >();
  private pendingCreationStarts = 0;

  constructor(private readonly host: SupervisorCreationHost) {}

  /** Attempts holding an admission slot but no registered process. */
  get pendingStarts(): number {
    return this.pendingCreationStarts;
  }

  /**
   * Save a new session's intent, then dispatch it. Every native new-session
   * launch passes through here once a creation store exists.
   */
  async startAdmittedSession(
    launch: AdmittedSessionLaunch,
  ): Promise<Process | QueuedResponse | QueueFullResponse> {
    const { projectId, projectPath, message, permissionMode, modelSettings } =
      launch;
    const { creation, launchOptions, provider } = launch;
    const store = this.host.sessionMetadataService!.creations;
    const requestId = creation.requestId ?? randomUUID();
    const request = {
      submissionHash: creation.submissionHash,
      lineage: creation.lineage,
      projectId,
      projectPath,
      ...(launchOptions.worktreePath
        ? { worktreePath: launchOptions.worktreePath }
        : {}),
      provider: provider.name,
      message: message.text,
      ...(creation.intent === "prepare" ? { intent: "prepare" as const } : {}),
      settings: {
        permissionMode: permissionMode ?? this.host.defaultPermissionMode,
        requestedModel:
          modelSettings?.requestedModel ?? modelSettings?.model ?? null,
        serviceTier: modelSettings?.serviceTier ?? null,
        thinking: modelSettings?.thinking ?? null,
        effort: modelSettings?.effort ?? null,
      },
      launch: snapshotCreationLaunch({
        ...modelSettings,
        promptSuggestionMode: resolvePromptSuggestionMode(
          modelSettings?.promptSuggestionMode,
          provider,
        ),
        runtimeOwner: provider.runtimeOwner ?? "local",
      }),
      input: snapshotCreationInput({
        schemaVersion: 1,
        automaticSource:
          message.automaticSource === "project-queue"
            ? "project-queue"
            : undefined,
        tempId: message.tempId,
        documents: message.documents,
        tempIds: message.tempIds,
        priority: message.priority,
        recapResumeHandled: message.recapResumeHandled,
        nativeReceiptId: creation.nativeReceiptId,
        idleTimeoutSeconds: creation.idleTimeoutSeconds,
        mode: message.mode,
        metadata: message.metadata,
      }),
    };
    const saved = await this.admitPreparedCreation(
      JSON.stringify([creation.context.owner, requestId]),
      creation.submissionHash ??
        JSON.stringify({
          request,
          attachments: creation.attachments,
          legacyFiles: { files: message.attachments, images: message.images },
          context: creation.context,
        }),
      async () => {
        const hasFiles =
          creation.attachments ||
          message.attachments?.length ||
          message.images?.length;
        const attachments = hasFiles
          ? await this.host.creationAttachments?.seal(
              creation.context.owner,
              requestId,
              creation.attachments,
              { files: message.attachments, images: message.images },
            )
          : undefined;
        if (hasFiles && !attachments)
          throw new Error("Creation attachment storage is unavailable");
        return store.admit({
          requestId,
          context: creation.context,
          // Outside the fingerprint above: a retry may find its link gone.
          request: {
            ...request,
            worktreeOwner: launchOptions.worktreeOwner,
            attachments,
          },
        });
      },
    );
    try {
      await creation.onAccepted?.(store.assertCurrent(saved.attempt));
      if (this.isAtCreationCapacity() && this.pendingCreationStarts < 16) {
        const preemptable = this.host.findPreemptableWorker();
        if (preemptable) {
          await authorizeInWorktree(
            this.host.sessionMetadataService,
            creation.authorize,
          )(saved);
          store.assertCurrent(saved.attempt);
          await this.host.preemptWorker(preemptable);
        }
      }
      return await this.startSavedSession(
        saved.attempt,
        creation.authorize,
        launchOptions.onStarted,
        launchOptions.onFailed,
      );
    } catch (error) {
      // Preemption/authority can fail before the dispatcher owns this item.
      try {
        const current = store.assertCurrent(saved.attempt);
        if (["saved", "queued"].includes(current.attempt.state))
          store.failBeforeEffects(saved.attempt, "launch-refused");
      } catch (failure) {
        if (!(failure instanceof StaleCreationAttempt)) throw failure;
      }
      throw error;
    }
  }

  coalesceCreation<T>(
    purpose: "launch" | "copy",
    fence: CreationAttemptFence,
    start: () => Promise<T>,
  ): Promise<T> {
    // beginDispatch advances proof generation inside the same execution.
    const key = `${purpose}:${fence.attemptId}`;
    const previous = this.savedStarts.get(key);
    if (previous !== undefined) return previous as Promise<T>;
    const promise = start().finally(() => this.savedStarts.delete(key));
    this.savedStarts.set(key, promise);
    return promise;
  }

  /** Coalesce concurrent ingress retries while this controller owns preflight. */
  startSavedSession(
    fence: CreationAttemptFence,
    authorize: AuthorizeSessionCreation,
    onStarted?: SessionStartedCallback,
    onFailed?: SessionLaunchOptions["onFailed"],
  ): Promise<Process | QueuedResponse | QueueFullResponse> {
    return this.coalesceCreation("launch", fence, () => {
      if (
        this.host.sessionMetadataService?.creations.assertCurrent(fence).request
          ?.intent === "copy"
      )
        throw new Error(
          "A transcript copy cannot be dispatched as initial native input",
        );
      return this.startSavedSessionOnce(fence, authorize, onStarted, onFailed);
    });
  }

  /** Dispatch already committed intent. The caller must supply current authority. */
  private async startSavedSessionOnce(
    fence: CreationAttemptFence,
    authorize: AuthorizeSessionCreation,
    onStarted?: SessionStartedCallback,
    onFailed?: SessionLaunchOptions["onFailed"],
  ): Promise<Process | QueuedResponse | QueueFullResponse> {
    const store = this.host.sessionMetadataService?.creations;
    if (!store) throw new Error("Durable session storage is unavailable");
    const saved = store.assertCurrent(fence);
    if (!["saved", "queued"].includes(saved.attempt.state)) {
      throw new Error("Creation is not waiting for dispatch");
    }
    const queued = this.host.workerQueue.findByCreationAttempt(fence.attemptId);
    if (queued) {
      return {
        queued: true,
        queueId: queued.id,
        position: this.host.workerQueue.getPosition(queued.id)!,
      };
    }
    if (this.isAtCreationCapacity()) {
      if (saved.attempt.state === "saved") store.markQueued(fence);
      const result = this.host.workerQueue.enqueue({
        type: "new-session",
        projectPath: saved.request!.projectPath,
        projectId: saved.request!.projectId,
        message: { text: "" },
        creationFence: fence,
        authorizeCreation: authorize,
        onStarted,
        onFailed,
      });
      if (isQueueFullError(result)) {
        store.failBeforeEffects(fence, "launch-refused");
        return result;
      }
      return {
        queued: true,
        queueId: result.queueId,
        position: result.position,
      };
    }
    const process = await this.dispatchSavedSession(fence, authorize);
    await notifyImmediateStart(
      { onStarted },
      process,
      saved.request!.projectId,
    );
    return process;
  }

  private hostedCreationRuntime(
    saved: SavedSessionCreation,
    fence: CreationAttemptFence,
    namespace: NativeSessionNamespace,
    authorize: () => Promise<void>,
  ): NonNullable<StartSessionOptions["creationRuntime"]> {
    const store = this.host.sessionMetadataService!.creations;
    const identity = parseCreationRuntimeIdentity({
      version: 1,
      sessionId: saved.sessionId,
      creationId: fence.creationId,
      attemptId: fence.attemptId,
      generation: fence.generation,
      nativeNamespace: namespace,
      nativeSessionId: this.host.resolveProvider({
        providerName: saved.request!.provider,
      })?.acceptsChosenSessionId
        ? parseNativeSessionId(saved.sessionId)
        : undefined,
      initialInputId: saved.initialInputId,
    });
    return {
      identity,
      authorize,
      observe(evidence) {
        const current = store.assertCurrent(fence);
        if (!sameCreationRuntimeIdentity(identity, evidence.identity))
          throw new Error("Hosted creation proof does not match saved attempt");
        if (!evidence.nativeSessionId) return;
        const native = nativeSessionRef(
          namespace.family,
          namespace.storageScope,
          evidence.nativeSessionId,
        );
        if (evidence.initialInputConsumed)
          store.confirmOwnedInput(fence, native, identity.initialInputId);
        else if (["dispatching", "bound"].includes(current.attempt.state))
          store.bindNative(fence, native);
      },
    };
  }

  async reconcileHostedCreation(sessionId: string): Promise<void> {
    if (!isYaSessionId(sessionId) || !isProviderRuntimeHostAvailable()) return;
    const store = this.host.sessionMetadataService?.creations;
    const saved = store?.getForSession(sessionId);
    if (
      !saved ||
      saved.deleted ||
      saved.request?.launch?.runtimeOwner !== "host" ||
      !this.host.resolveProvider({ providerName: saved.request.provider })
        ?.getNewSessionNamespace
    )
      return;
    if (
      saved.attempt.state === "bound" &&
      (saved.attempt.delivery === "consumed" || saved.request.intent)
    )
      return;
    const namespace = store!.getDispatchNamespace(saved.attempt);
    if (!namespace) return;
    const runtime = (await listHostedProviderRuntimes(sessionId)).find(
      (value) =>
        value.sessionId === sessionId &&
        value.state !== "closing" &&
        value.creation,
    );
    if (!runtime?.creation) return;
    const contract = this.hostedCreationRuntime(
      saved,
      saved.attempt,
      namespace,
      async () => {
        store!.assertCurrent(saved.attempt);
      },
    );
    contract.observe(runtime.creation);
  }

  async hostedSavedLaunch(
    sessionId: string,
  ): Promise<ManagedProviderLaunch | undefined> {
    if (!isYaSessionId(sessionId)) return undefined;
    const store = this.host.sessionMetadataService?.creations;
    const saved = store?.getForSession(sessionId);
    if (saved?.deleted)
      throw new SessionMessageRejectedError("Session creation was deleted");
    if (saved?.request?.launch?.runtimeOwner !== "host") return undefined;
    if (
      !this.host.resolveProvider({ providerName: saved.request.provider })
        ?.getNewSessionNamespace ||
      !isProviderRuntimeHostAvailable()
    )
      throw new Error("Saved creation host owner is unavailable");
    const namespace = store!.getDispatchNamespace(saved.attempt);
    if (!namespace)
      throw new Error("Saved creation has no dispatched host owner");
    if (
      saved.attempt.state === "bound" &&
      (saved.attempt.delivery === "consumed" || saved.request.intent)
    ) {
      const runtime = (await listHostedProviderRuntimes(sessionId)).find(
        (value) => value.sessionId === sessionId && value.state !== "closing",
      );
      store!.assertCurrent(saved.attempt);
      // A surviving creation worker keeps its original protocol/attempt. After
      // confirmed input and owner loss, continue N; never redispatch saved I.
      if (!runtime || runtime.binding) return undefined;
    }
    const authorize = async () => {
      store!.assertCurrent(saved.attempt);
      if (!isProviderRuntimeHostAvailable())
        throw new Error("Saved creation host owner is unavailable");
    };
    return {
      identity: creationProcessIdentity(store!, saved.attempt, namespace),
      apiIdleTimeout: apiIdleTimeout(saved),
      authorize,
      runtime: this.hostedCreationRuntime(
        saved,
        saved.attempt,
        namespace,
        authorize,
      ),
    };
  }

  isSavedHostedSession(sessionId: string): boolean {
    if (!isYaSessionId(sessionId)) return false;
    const saved =
      this.host.sessionMetadataService?.creations?.getForSession(sessionId);
    if (saved?.deleted)
      throw new SessionMessageRejectedError("Session creation was deleted");
    return saved?.request?.launch?.runtimeOwner === "host";
  }

  requiresRetainedHostedRuntime(
    sessionId: string,
    settings?: ModelSettings,
  ): boolean {
    return requiresRetainedScopedRuntime(
      sessionId,
      this.host.sessionMetadataService,
      () => this.host.resolveProvider(settings),
    );
  }

  async dispatchSavedSession(
    fence: CreationAttemptFence,
    authorizeCaller: AuthorizeSessionCreation,
  ): Promise<Process> {
    const store = this.host.sessionMetadataService!.creations;
    const authorize = authorizeInWorktree(
      this.host.sessionMetadataService,
      authorizeCaller,
    );
    return this.runCreationAttempt(fence, async (saved, beginDispatch) => {
      const request = saved.request;
      if (!request?.launch || !saved.initialInputId)
        throw new Error("Saved creation lacks launch/input identity");
      const launch = request.launch;
      assertProviderSupported(request.provider);
      // Runtime and namespace are frozen intent; current authority stays live.
      if (
        !this.host.resolveProvider({ providerName: request.provider })
          ?.getNewSessionNamespace
      ) {
        throw new Error(
          "This creation requires a dispatcher not yet qualified",
        );
      }
      const hosted = launch.runtimeOwner === "host";
      await authorize(saved);
      store.assertCurrent(fence);
      const modelSettings: ModelSettings = {
        ...launch,
        admissionTier: creationAdmissionTier(saved.context),
        instructionUsername:
          saved.context.owner.kind === "limited"
            ? saved.context.owner.username
            : undefined,
        providerName: request.provider,
        requestedModel: request.settings.requestedModel ?? undefined,
        serviceTier: request.settings.serviceTier ?? undefined,
        thinking: request.settings.thinking ?? undefined,
        effort: request.settings.effort ?? undefined,
      };
      const provider = this.host.resolveProvider(modelSettings);
      assertSavedProviderLaunch(
        provider,
        hosted,
        Boolean(request.attachments?.files.some((file) => file.inlineImage)),
      );
      if (hosted)
        await assertHostedCreationSupport(request.provider, {
          sandbox: launch.sandboxLevel === "project-write",
        });
      const routed = Boolean(launch.routerAccountId || launch.routerPoolId);
      assertSavedProviderReady(
        store,
        fence,
        provider.name,
        await provider.getAuthStatus(),
        routed,
      );
      const sessionSandbox = await prepareProviderSessionSandbox(
        newSessionSandboxOptions(
          this.host,
          provider.name,
          request.projectPath,
          modelSettings,
          undefined,
        ),
      );
      const namespace = await resolveSavedCreationNamespace(
        provider,
        request.projectPath,
        sessionSandbox,
        routed,
      );
      await authorize(store.assertCurrent(fence));
      const attachments = request.attachments
        ? await this.host.creationAttachments?.materialize(
            request.attachments,
            request.projectPath,
            saved.sessionId,
          )
        : undefined;
      if (request.attachments && !attachments)
        throw new Error("Creation attachment storage is unavailable");
      if (request.attachments) await authorize(store.assertCurrent(fence));
      const currentFence = beginDispatch(namespace);
      const identity = creationProcessIdentity(store, currentFence, namespace);
      const managedIdentity: ManagedProcessIdentity = {
        ...identity,
        bindNative(id) {
          // Claude's first vertical explicitly requests this native spelling.
          if (
            provider.acceptsChosenSessionId &&
            id !== parseNativeSessionId(saved.sessionId)
          )
            throw new Error("Provider did not honor its chosen native id");
          identity.bindNative(id);
        },
      };
      const currentAuthority = async () => {
        await authorize(store.assertCurrent(currentFence));
        if (hosted && !isProviderRuntimeHostAvailable())
          throw new Error("Saved creation runtime owner is unavailable");
      };
      return await this.host.startProviderSession(
        request.projectPath,
        request.projectId,
        request.intent === "prepare"
          ? undefined
          : {
              text: request.message,
              attachments: attachments?.filter((file) => !file.inlineImage),
              images: attachments
                ? await Promise.all(
                    attachments
                      .filter((file) => file.inlineImage)
                      .map(
                        async (file) =>
                          `data:${file.mimeType};base64,${(await readFile(file.path)).toString("base64")}`,
                      ),
                  )
                : undefined,
              documents: request.input?.documents,
              tempIds: request.input?.tempIds,
              priority: request.input?.priority,
              recapResumeHandled: request.input?.recapResumeHandled,
              uuid: saved.initialInputId,
              automaticSource: request.input?.automaticSource,
              tempId: request.input?.tempId,
              mode: request.input?.mode,
              metadata: {
                ...request.input?.metadata,
                ...(saved.context.owner.kind === "limited"
                  ? { sentByUser: saved.context.owner.username }
                  : {}),
                ...(request.input?.nativeReceiptId
                  ? { apiSubmissionId: request.input.nativeReceiptId }
                  : {}),
              },
            },
        undefined,
        request.settings.permissionMode,
        modelSettings,
        provider,
        false,
        request.intent !== "prepare",
        {
          identity: managedIdentity,
          apiIdleTimeout: apiIdleTimeout(saved),
          authorize: currentAuthority,
          sessionSandbox,
          runtime: hosted
            ? this.hostedCreationRuntime(
                saved,
                currentFence,
                namespace,
                currentAuthority,
              )
            : undefined,
        },
      );
    });
  }

  /** The single attempt/effect fence and failure owner for launch and copy. */
  async runCreationAttempt<T>(
    fence: CreationAttemptFence,
    execute: (
      saved: SavedSessionCreation,
      beginDispatch: (
        namespace: NativeSessionNamespace,
      ) => CreationAttemptFence,
    ) => Promise<T>,
  ): Promise<T> {
    const store = this.host.sessionMetadataService!.creations;
    let currentFence = fence;
    this.pendingCreationStarts++;
    try {
      return await execute(store.assertCurrent(fence), (namespace) => {
        currentFence = store.beginDispatch(currentFence, namespace);
        return currentFence;
      });
    } catch (error) {
      try {
        const current = store.assertCurrent(currentFence);
        if (["saved", "queued"].includes(current.attempt.state))
          store.failBeforeEffects(
            currentFence,
            error instanceof ProviderHostOutdated
              ? "provider-host-outdated"
              : "launch-refused",
          );
        else if (
          !recordKnownProviderRefusal(store, currentFence, current, error) &&
          ["dispatching", "bound"].includes(current.attempt.state) &&
          current.attempt.delivery !== "consumed" &&
          !(current.request?.intent && current.attempt.state === "bound")
        )
          store.markUncertain(currentFence);
      } catch (recordError) {
        if (!(recordError instanceof StaleCreationAttempt)) throw recordError;
      }
      throw error;
    } finally {
      this.pendingCreationStarts--;
      this.host.emitWorkerActivity();
      // Reuse the incumbent queue after an admission slot settles. A microtask
      // avoids recursive draining when many saved requests fail preflight.
      queueMicrotask(() => {
        void this.host.processQueue();
      });
    }
  }

  private admitPreparedCreation(
    key: string,
    fingerprint: string,
    prepare: () => Promise<SavedSessionCreation>,
  ): Promise<SavedSessionCreation> {
    const previous = this.creationAdmissions.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new SessionCreationConflict();
      return previous.promise;
    }
    if (this.creationAdmissions.size >= 16)
      throw new SessionCreationCapacityError();
    const promise = prepare().finally(() =>
      this.creationAdmissions.delete(key),
    );
    this.creationAdmissions.set(key, { fingerprint, promise });
    return promise;
  }

  /** The same eligibility decision is used by ingress adapters and admission. */
  supportsDurableSessionCreation(
    _message: UserMessage,
    modelSettings: ModelSettings | undefined,
    _options: {
      owner?: CreationContext["owner"];
      stagedAttachments?: boolean;
      nativeReceiptId?: string;
      intent?: "prepare";
    } = {},
  ): boolean {
    return Boolean(
      this.host.resolveProvider(modelSettings)?.getNewSessionNamespace &&
        this.host.sessionMetadataService?.creations,
    );
  }

  isAtCreationCapacity(): boolean {
    return (
      this.pendingCreationStarts >= 16 ||
      (this.host.maxWorkers > 0 &&
        this.host.processes.size + this.pendingCreationStarts >=
          this.host.maxWorkers)
    );
  }

  /** Close the saved creation behind a queue entry the user cancelled. */
  cancelQueuedCreation(queueId: string): void {
    const fence = this.host.workerQueue.findById(queueId)?.creationFence;
    if (fence) {
      const store = this.host.sessionMetadataService!.creations;
      try {
        const saved = store.assertCurrent(fence);
        if (["saved", "queued"].includes(saved.attempt.state)) {
          store.failBeforeEffects(fence, "cancelled");
        }
      } catch (error) {
        if (!(error instanceof StaleCreationAttempt)) throw error;
      }
    }
  }
}
