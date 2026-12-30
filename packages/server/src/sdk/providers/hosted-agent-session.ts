import { createConnection, type Socket } from "node:net";
import { parseProviderSteeringState } from "@yep-anywhere/shared";
import type { PermissionMode } from "@yep-anywhere/shared";
import { AgentApiControllerService } from "../../agent-api/controller-service.js";
import { getLogger } from "../../logging/logger.js";
import type {
  ProviderActivitySnapshot,
  ProviderRetentionSnapshot,
  SDKMessage,
  ToolApprovalResult,
} from "../types.js";
import { sessionPublicationArgs } from "./agentctl-session-env.js";
import {
  BOUND_RUNTIME_PROTOCOL_VERSION,
  sameBoundRuntimeIdentity,
} from "./bound-runtime-identity.mjs";
import {
  parseCreationRuntimeEvidence,
  sameCreationRuntimeIdentity,
  type CreationRuntimeEvidence,
} from "./creation-runtime-identity.js";
import {
  boundRuntimeIdentity,
  runtimeControllerFields,
} from "./hosted-launch-recipe.js";
import { HostedMessageQueue } from "./hosted-message-queue.js";
import { HostedNativeOwnerSync } from "./hosted-native-owner.js";
import {
  reviveActivity,
  reviveRetention,
} from "./hosted-provider-snapshots.js";
import {
  forgetRuntime,
  forgetRuntimeAfterOwnerLoss,
  hostedSessionIds,
  rememberRuntime,
} from "./hosted-runtime-sessions.js";
import {
  getRuntimeHost,
  requestHost,
  setRuntimeSession,
  type RuntimeHostEnvironment,
} from "./provider-host-pool.js";
import type { HostedProviderRuntimeInfo } from "./provider-host-types.js";
import type {
  AgentSession,
  ProviderSessionOptionsUpdateResult,
  StartSessionOptions,
} from "./types.js";

const HOST_REQUEST_TIMEOUT_MS = 15_000;
const WORKER_RPC_TIMEOUT_MS = 30_000;
const WORKER_PROTOCOL_VERSION = 1;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Hono's controller for one Provider Host worker: it attaches to the
 * worker's socket, replays its events, answers its approvals and presents
 * the worker as an ordinary `AgentSession`.
 */
export class HostedAgentSession {
  private socket: Socket;
  private eventQueue: Array<{ sequence: number; message: SDKMessage }> = [];
  private iteratorWaiters: Array<{
    resolve: (result: IteratorResult<SDKMessage>) => void;
    reject: (error: Error) => void;
  }> = [];
  private pendingRpc = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timeout?: ReturnType<typeof setTimeout>;
    }
  >();
  private nextRpcId = 1;
  private lastYieldedSequence: number | null = null;
  private done = false;
  private failure: Error | null = null;
  private detaching = false;
  private providerAlive = true;
  /** The worker's socket can close while its provider group survives. */
  private stopUnconfirmed = false;
  private activeProviderTurn = false;
  private providerActivity: ProviderActivitySnapshot;
  private providerRetention: ProviderRetentionSnapshot;
  private handledApprovals = new Set<string>();
  private queuedApprovals = new Map<string, Record<string, unknown>>();
  private approvalControllers = new Map<string, AbortController>();
  private agentApi = new AgentApiControllerService(
    () => this.options,
    (message) => this.replyAgentApi(message),
  );
  private callbacksActive = false;
  private pendingAppliedPermissionMode: PermissionMode | undefined;
  private initializedSessionId: string | undefined;
  private steering:
    | import("@yep-anywhere/shared").ProviderSteeringState
    | undefined;
  readonly queue: HostedMessageQueue;
  private readonly nativeOwner: HostedNativeOwnerSync;

  private constructor(
    private readonly runtime: HostedProviderRuntimeInfo,
    private readonly options: StartSessionOptions,
    socket: Socket,
  ) {
    this.socket = socket;
    this.providerActivity = reviveActivity(runtime.worker.providerActivity);
    this.providerRetention = reviveRetention(runtime.worker.providerRetention);
    this.queue = new HostedMessageQueue(
      runtime.worker.queueDepth,
      (message) => this.send(message),
      <T>(method: string, args?: unknown[]) => this.rpc<T>(method, args),
      options.assertResumeAdmission,
      runtime.worker.capabilities,
    );
    this.nativeOwner = new HostedNativeOwnerSync(
      options,
      (method, args) => this.rpc(method, args),
      (message) => this.send(message),
      () => this.done || this.detaching || this.socket.destroyed,
    );
  }

  static async connect(
    runtime: HostedProviderRuntimeInfo,
    options: StartSessionOptions,
    hydrateHistory = false,
  ): Promise<AgentSession> {
    const environment = getRuntimeHost(runtime.runtimeId);
    await options.creationRuntime?.authorize();
    options.assertResumeAdmission?.();
    if (!runtime.worker)
      throw new Error("Provider worker is not ready to attach");
    const socket = createConnection(runtime.socketPath);
    // Keep construction failures exception-safe before attach installs the
    // request/lifetime listeners (a failed connect may report asynchronously).
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    try {
      const proxy = new HostedAgentSession(runtime, options, socket);
      await proxy.attach(environment);
      options.assertResumeAdmission?.();
      const publicSessionId =
        options.creationRuntime?.identity.sessionId ??
        options.publicSessionId ??
        options.resumeSessionId;
      if (publicSessionId && options.getSessionChildEnv) {
        await proxy.rpc(
          "publishAgentctlSessionId",
          sessionPublicationArgs(publicSessionId, options),
        );
      }
      await requestHost("confirmAttach", {
        runtimeId: runtime.runtimeId,
        ...runtimeControllerFields(options),
      });
      if (hydrateHistory) {
        const history = options.instructionReadHistory ?? [];
        for (let offset = 0; offset < history.length; offset += 32) {
          await proxy.rpc("hydrateInstructionReadHistory", [
            history.slice(offset, offset + 32),
            false,
          ]);
        }
        await proxy.rpc("hydrateInstructionReadHistory", [[], true]);
      }
      return proxy.toAgentSession();
    } catch (error) {
      socket.destroy();
      forgetRuntimeAfterOwnerLoss(runtime.runtimeId);
      throw error;
    }
  }

  private attach(environment: RuntimeHostEnvironment): Promise<void> {
    return new Promise((resolve, reject) => {
      let buffer = "";
      let attached = false;
      const timeout = setTimeout(() => {
        if (!attached) reject(new Error("Provider worker attach timed out"));
        this.socket.destroy();
      }, HOST_REQUEST_TIMEOUT_MS);
      this.socket.on("connect", () => {
        this.send({
          type: "attach",
          token: environment.token,
          generation: environment.generation,
          protocolVersion: this.workerProtocolVersion(),
          ...(this.options.creationRuntime
            ? { creation: this.options.creationRuntime.identity }
            : {}),
          ...(boundRuntimeIdentity(this.options)
            ? { binding: boundRuntimeIdentity(this.options) }
            : {}),
          agentApiPeerGrantId: this.options.agentApi?.peerGrantId,
          agentApiPeersAllowed: Boolean(
            this.options.agentApi?.peerAccess &&
              this.options.agentApi?.peerGrantId &&
              this.options.onAgentApiRead,
          ),
          agentApiAllowed: Boolean(
            this.options.agentApi && this.options.onAgentApiRead,
          ),
          agentApiHttp: true,
        });
      });
      this.socket.on("data", (chunk) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const rawLine of lines) {
          if (!rawLine.trim()) continue;
          let message: Record<string, unknown>;
          try {
            message = JSON.parse(rawLine) as Record<string, unknown>;
          } catch {
            this.fail(new Error("Provider worker sent invalid JSON"));
            continue;
          }
          const reply = attached ? undefined : this.readAttachReply(message);
          if (reply) {
            clearTimeout(timeout);
            if (reply.attached) {
              attached = true;
              resolve();
            } else {
              reject(reply.reason);
              this.socket.destroy();
            }
            continue;
          }
          try {
            this.handleMessage(message);
          } catch (error) {
            this.fail(
              error instanceof Error ? error : new Error(String(error)),
            );
            this.socket.destroy();
          }
        }
      });
      this.socket.on("error", (error) => {
        if (!attached) {
          clearTimeout(timeout);
          reject(error);
        } else this.workerLost(`connection failed: ${error.message}`);
      });
      this.socket.on("close", () => {
        clearTimeout(timeout);
        if (!attached)
          reject(new Error("Provider worker closed during attach"));
        if (!this.done && !this.detaching) this.workerLost("connection closed");
        this.finishIterator();
      });
    });
  }

  private workerProtocolVersion(): number {
    if (boundRuntimeIdentity(this.options))
      return BOUND_RUNTIME_PROTOCOL_VERSION;
    return this.options.creationRuntime ? 2 : WORKER_PROTOCOL_VERSION;
  }

  /**
   * The worker's answer to `attach`, with its state applied when it accepted;
   * undefined for any other frame that arrives before the answer.
   */
  private readAttachReply(
    message: Record<string, unknown>,
  ): { attached: true } | { attached: false; reason: unknown } | undefined {
    if (message.type === "error")
      return { attached: false, reason: new Error(String(message.error)) };
    if (message.type !== "attached") return undefined;
    if (message.protocolVersion !== this.workerProtocolVersion())
      return {
        attached: false,
        reason: new Error("Provider worker protocol is incompatible"),
      };
    try {
      this.applyAttachedState(message);
    } catch (reason) {
      return { attached: false, reason };
    }
    return { attached: true };
  }

  private workerLost(detail: string): void {
    this.providerAlive = false;
    forgetRuntimeAfterOwnerLoss(this.runtime.runtimeId);
    if (!this.detaching) this.nativeOwner.end("exited");
    this.fail(new Error(`Provider worker process exited or ${detail}`));
  }

  private applyAttachedState(message: Record<string, unknown>): void {
    this.steering = parseProviderSteeringState(message.steering);
    if (this.options.creationRuntime) {
      const evidence = this.observeCreationEvidence(message.creation);
      this.initializedSessionId = evidence.nativeSessionId;
    }
    this.providerAlive = message.providerAlive !== false;
    this.activeProviderTurn = message.activeProviderTurn === true;
    this.queue.applyAttached(message);
    this.providerActivity = reviveActivity(
      message.providerActivity as ProviderActivitySnapshot | undefined,
    );
    this.providerRetention = reviveRetention(
      message.providerRetention as ProviderRetentionSnapshot | undefined,
    );
    if (message.appliedPermissionMode) {
      this.pendingAppliedPermissionMode =
        message.appliedPermissionMode as PermissionMode;
    }
    this.nativeOwner.observe(message.nativeOwner);
    // Every provider reports init as its first event, so an owner that has
    // already acknowledged an event will never replay init to this
    // controller. Workers predating the explicit field fall back to the
    // runtime's bound session id.
    if (this.options.creationRuntime) return;
    const binding = boundRuntimeIdentity(this.options);
    if (binding) {
      if (
        !sameBoundRuntimeIdentity(binding, message.binding) ||
        (message.providerSessionId !== undefined &&
          message.providerSessionId !== binding.native.id) ||
        (Number(message.acknowledgedSequence ?? 0) > 0 &&
          !message.providerSessionId)
      )
        throw new Error(
          "Attached worker has conflicting native binding evidence",
        );
      this.initializedSessionId =
        typeof message.providerSessionId === "string"
          ? message.providerSessionId
          : undefined;
      return;
    }
    const providerSessionId = message.providerSessionId;
    this.initializedSessionId =
      typeof providerSessionId === "string" && providerSessionId
        ? providerSessionId
        : Number(message.acknowledgedSequence ?? 0) > 0
          ? (this.runtime.sessionId ?? this.options.resumeSessionId)
          : undefined;
  }

  private handleMessage(message: Record<string, unknown>): void {
    switch (message.type) {
      case "creationEvidence":
        this.observeCreationEvidence(message.creation);
        return;
      case "event":
        if (message.providerRetention) {
          this.providerActivity = reviveActivity(
            message.providerActivity as ProviderActivitySnapshot | undefined,
          );
          this.providerRetention = reviveRetention(
            message.providerRetention as ProviderRetentionSnapshot,
          );
        }
        this.enqueueEvent({
          sequence: Number(message.sequence),
          message: message.message as SDKMessage,
        });
        return;
      case "queueDepth":
        this.queue.updateDepth(Number(message.depth));
        return;
      case "queueRemoved":
        this.queue.removeAccepted(
          Array.isArray(message.uuids)
            ? message.uuids.map((value) => String(value))
            : [],
        );
        return;
      case "queueYielded":
        this.queue.notifyYielded(
          Array.isArray(message.uuids)
            ? message.uuids.map((value) => String(value))
            : [],
        );
        return;
      case "queuePushRejected": {
        const error = String(
          message.error ?? "Provider worker rejected queued input",
        );
        const uuid =
          typeof message.uuid === "string" ? message.uuid : undefined;
        getLogger().warn(
          {
            event: "provider_worker_queue_push_rejected",
            runtimeId: this.runtime.runtimeId,
            uuid,
            error,
          },
          "Provider worker rejected queued input",
        );
        this.queue.rejectPendingPush(uuid, error);
        return;
      }
      case "permissionMode":
        this.pendingAppliedPermissionMode = message.mode as PermissionMode;
        if (this.callbacksActive) {
          this.options.onPermissionModeApplied?.(
            this.pendingAppliedPermissionMode,
          );
        }
        return;
      case "nativeOwner":
        this.nativeOwner.observe(message.value);
        return;
      case "providerRetention":
        this.providerRetention = reviveRetention(
          message.value as ProviderRetentionSnapshot,
        );
        if (this.callbacksActive) {
          this.options.onProviderRetentionChange?.();
        }
        return;
      case "approval":
        void this.handleApproval(message);
        return;
      case "agentApiRead":
      case "agentApiHttp":
        void this.agentApi.serve(message);
        return;
      case "agentApiCancel":
        this.agentApi.cancel(message);
        return;
      case "approvalCancelled":
        this.cancelApproval(String(message.requestId));
        return;
      case "rpcResult":
        this.resolveRpc(message);
        return;
      case "complete":
        this.providerAlive = false;
        forgetRuntime(this.runtime.runtimeId);
        this.nativeOwner.end("exited");
        this.done = true;
        this.finishIterator();
        return;
      case "failed":
        this.providerAlive = false;
        forgetRuntime(this.runtime.runtimeId);
        this.nativeOwner.end("exited");
        this.fail(
          new Error(
            `Provider worker process exited: ${String(
              message.error ?? "unknown failure",
            )}`,
          ),
        );
        return;
    }
  }

  private enqueueEvent(event: { sequence: number; message: SDKMessage }): void {
    const waiter = this.iteratorWaiters.shift();
    if (waiter) {
      this.lastYieldedSequence = event.sequence;
      waiter.resolve({ done: false, value: event.message });
      return;
    }
    this.eventQueue.push(event);
  }

  private iteratorNext(): Promise<IteratorResult<SDKMessage>> {
    if (this.lastYieldedSequence !== null) {
      this.send({ type: "ack", sequence: this.lastYieldedSequence });
      this.lastYieldedSequence = null;
    }
    const event = this.eventQueue.shift();
    if (event) {
      this.lastYieldedSequence = event.sequence;
      return Promise.resolve({ done: false, value: event.message });
    }
    if (this.failure) return Promise.reject(this.failure);
    if (this.done) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve, reject) => {
      this.iteratorWaiters.push({ resolve, reject });
    });
  }

  private finishIterator(): void {
    const waiters = this.iteratorWaiters.splice(0);
    for (const waiter of waiters) {
      if (this.failure) waiter.reject(this.failure);
      else waiter.resolve({ done: true, value: undefined });
    }
  }

  private fail(error: Error): void {
    if (!this.failure) this.failure = error;
    this.done = true;
    for (const pending of this.pendingRpc.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pendingRpc.clear();
    this.cancelApprovals();
    this.finishIterator();
  }

  private send(message: unknown): void {
    if (
      message &&
      typeof message === "object" &&
      "type" in message &&
      message.type === "queuePush"
    )
      this.options.assertResumeAdmission?.();
    if (this.socket.destroyed)
      throw new Error("Provider worker is disconnected");
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  private rpc<T>(method: string, args: unknown[] = []): Promise<T> {
    // Cleanup and publication must remain possible after deletion. Only
    // methods capable of submitting new provider input cross this fence.
    if (
      method === "steer" ||
      method === "appendConversationContext" ||
      method === "forceReadInstructions" ||
      method === "refreshPromptCache" ||
      method === "runProviderCommand"
    )
      this.options.assertResumeAdmission?.();
    const id = this.nextRpcId++;
    return new Promise<unknown>((resolve, reject) => {
      // A compaction runs unbounded, as in process; disconnect rejects it. An
      // answer about unread input must not be missed: it says what is queued.
      const timeout =
        method === "runProviderCommand" || method === "replaceQueued"
          ? undefined
          : setTimeout(() => {
              this.pendingRpc.delete(id);
              reject(new Error(`Provider worker ${method} timed out`));
            }, WORKER_RPC_TIMEOUT_MS);
      this.pendingRpc.set(id, { resolve, reject, timeout });
      try {
        this.send({ type: "rpc", id, method, args });
      } catch (error) {
        clearTimeout(timeout);
        this.pendingRpc.delete(id);
        reject(error);
      }
    }) as Promise<T>;
  }

  private resolveRpc(message: Record<string, unknown>): void {
    const id = Number(message.id);
    const pending = this.pendingRpc.get(id);
    if (!pending) {
      if (message.ok === false) {
        const error = String(message.error ?? "Provider worker RPC failed");
        const rejected = Number.isFinite(id)
          ? this.queue.rejectPushById(id, error)
          : undefined;
        getLogger().warn(
          {
            event: rejected
              ? "provider_worker_queue_push_rejected"
              : "provider_worker_unmatched_rpc_error",
            runtimeId: this.runtime.runtimeId,
            rpcId: message.id,
            ...(rejected?.uuid ? { uuid: rejected.uuid } : {}),
            error,
          },
          rejected
            ? "Provider worker rejected queued input"
            : "Provider worker returned an unmatched error response",
        );
      }
      return;
    }
    this.pendingRpc.delete(id);
    clearTimeout(pending.timeout);
    if (message.ok === false) {
      pending.reject(
        new Error(String(message.error ?? "Provider worker RPC failed")),
      );
    } else {
      pending.resolve(message.result);
    }
  }

  private async handleApproval(
    message: Record<string, unknown>,
  ): Promise<void> {
    const requestId = String(message.requestId);
    if (this.handledApprovals.has(requestId)) return;
    if (!this.callbacksActive) {
      this.queuedApprovals.set(requestId, message);
      return;
    }
    this.handledApprovals.add(requestId);
    this.queuedApprovals.delete(requestId);
    const approval = this.options.onToolApproval;
    const controller = new AbortController();
    this.approvalControllers.set(requestId, controller);
    let result: ToolApprovalResult;
    try {
      result = approval
        ? await approval(String(message.toolName), message.input, {
            signal: controller.signal,
            permissionMode: message.permissionMode as
              | PermissionMode
              | undefined,
          })
        : { behavior: "deny", message: "No approval handler is attached" };
    } catch (error) {
      result = {
        behavior: "deny",
        message: `Approval handler failed: ${errorMessage(error)}`,
      };
    } finally {
      this.approvalControllers.delete(requestId);
    }
    if (!this.detaching && !this.socket.destroyed) {
      this.send({ type: "approvalResult", requestId, result });
    }
  }

  private cancelApproval(requestId: string): void {
    this.queuedApprovals.delete(requestId);
    this.approvalControllers.get(requestId)?.abort();
  }

  private cancelApprovals(): void {
    this.agentApi.cancelAll();
    this.queuedApprovals.clear();
    for (const controller of this.approvalControllers.values()) {
      controller.abort();
    }
    this.approvalControllers.clear();
  }

  private async detach(): Promise<void> {
    this.detaching = true;
    this.nativeOwner.end("detached");
    this.cancelApprovals();
    await requestHost("release", {
      runtimeId: this.runtime.runtimeId,
      ...runtimeControllerFields(this.options),
    });
    this.done = true;
    this.finishIterator();
    // A replacement controller can reach the worker before it observes FIN.
    if (!this.socket.destroyed)
      await new Promise<void>((resolve) => {
        this.socket.once("close", () => resolve());
        this.socket.setTimeout(1000, () => this.socket.destroy());
        this.socket.end();
      });
  }

  private observeCreationEvidence(value: unknown): CreationRuntimeEvidence {
    const creation = this.options.creationRuntime;
    if (!creation)
      throw new Error("Legacy worker sent managed creation evidence");
    const evidence = parseCreationRuntimeEvidence(value);
    if (!sameCreationRuntimeIdentity(creation.identity, evidence.identity))
      throw new Error(
        "Worker creation evidence does not match current attempt",
      );
    creation.observe(evidence);
    return evidence;
  }

  private replyAgentApi(message: Record<string, unknown>): void {
    if (this.detaching || this.socket.destroyed) return;
    try {
      this.send(message);
    } catch {
      // The controller socket may close between the guard and the write.
    }
  }

  private activateCallbacks(): void {
    if (this.callbacksActive) return;
    this.callbacksActive = true;
    // A Process that starts idle reports no idle edge the worker waits for.
    if (!this.activeProviderTurn) this.queue.onConsumerIdle();
    if (this.pendingAppliedPermissionMode) {
      this.options.onPermissionModeApplied?.(this.pendingAppliedPermissionMode);
    }
    for (const approval of this.queuedApprovals.values()) {
      void this.handleApproval(approval);
    }
  }

  private async abort(): Promise<void> {
    this.stopUnconfirmed = true;
    try {
      // The host owns the bounded cooperative/TERM/KILL ladder. Going through
      // it directly prevents a hung provider abort RPC from delaying cleanup.
      await requestHost("terminate", { runtimeId: this.runtime.runtimeId });
      this.stopUnconfirmed = false;
      forgetRuntime(this.runtime.runtimeId);
    } finally {
      this.nativeOwner.end("exited");
      this.cancelApprovals();
      this.providerAlive = false;
      this.done = true;
      this.socket.destroy();
      this.finishIterator();
    }
  }

  private getRuntimeUnviewedSince(): Date | undefined {
    return this.runtime.unviewedSince
      ? new Date(this.runtime.unviewedSince)
      : undefined;
  }

  private async setRuntimeViewerPresence(hasViewers: boolean): Promise<void> {
    const runtime = await requestHost<HostedProviderRuntimeInfo>(
      "setViewerPresence",
      {
        runtimeId: this.runtime.runtimeId,
        hasViewers,
      },
    );
    this.runtime.unviewedSince = runtime.unviewedSince;
  }

  private toAgentSession(): AgentSession {
    const iterator: AsyncIterableIterator<SDKMessage> = {
      [Symbol.asyncIterator]: () => iterator,
      next: () => this.iteratorNext(),
      return: async () => {
        this.done = true;
        this.finishIterator();
        return { done: true, value: undefined };
      },
    };
    const capabilities = this.runtime.worker.capabilities;
    return {
      iterator,
      queue: this.queue,
      abort: () => this.abort(),
      detachForServerReload: () => this.detach(),
      activateCallbacks: () => this.activateCallbacks(),
      isProcessAlive: () => this.providerAlive || this.stopUnconfirmed,
      pid: this.runtime.pid,
      sessionId: this.runtime.worker.sessionId,
      ...(this.runtime.reattach.gatewayServiceId
        ? { gatewayServiceId: this.runtime.reattach.gatewayServiceId }
        : {}),
      initializedSessionId: this.initializedSessionId,
      initialSteering: this.steering,
      initialTurnState: this.activeProviderTurn ? "in-turn" : "idle",
      ...(capabilities.probeLiveness
        ? {
            probeLiveness: async () => {
              const result = await this.rpc<{
                status: import("@yep-anywhere/shared").SessionLivenessProbeStatus;
                source: string;
                detail?: string;
                checkedAt?: string | Date;
              }>("probeLiveness");
              return {
                ...result,
                checkedAt: result.checkedAt
                  ? new Date(result.checkedAt)
                  : undefined,
              };
            },
          }
        : {}),
      ...(capabilities.getProviderActivity
        ? { getProviderActivity: () => this.providerActivity }
        : {}),
      ...(capabilities.getProviderRetention
        ? {
            getProviderRetention: (read) => {
              this.nativeOwner.readRetention(capabilities, read);
              return this.providerRetention;
            },
          }
        : {}),
      ...(this.runtime.lifecycleCapabilities?.viewerPresence
        ? {
            getRuntimeUnviewedSince: () => this.getRuntimeUnviewedSince(),
            setRuntimeViewerPresence: (hasViewers: boolean) =>
              this.setRuntimeViewerPresence(hasViewers),
          }
        : {}),
      ...(capabilities.refreshPromptCache
        ? { refreshPromptCache: (arg) => this.rpc("refreshPromptCache", [arg]) }
        : {}),
      ...(capabilities.publishAgentSelfSelection
        ? {
            publishAgentSelfSelection: (selection) =>
              this.rpc<void>("publishAgentSelfSelection", [selection]),
          }
        : {}),
      ...(capabilities.publishAgentSessionViews
        ? {
            publishAgentSessionViews: (views) =>
              this.rpc<void>("publishAgentSessionViews", [views]),
          }
        : {}),
      ...(capabilities.peerAgentApi
        ? {
            revokePeerAgentApiAccess: (grantId?: string) =>
              this.rpc<void>("revokePeerAgentApiAccess", [grantId]),
          }
        : {}),
      ...(capabilities.agentApi
        ? {
            revokeAgentApiAccess: () => this.rpc<void>("revokeAgentApiAccess"),
            agentApiManagement: capabilities.agentApiManagement,
          }
        : {}),
      publishAgentctlSessionId: async (sessionId, browserDebugEnvironment) => {
        const binding = boundRuntimeIdentity(this.options);
        if (binding && sessionId !== binding.sessionId)
          throw new Error(
            "Continuation child publication must use the YA identity",
          );
        if (
          this.options.creationRuntime &&
          sessionId !== this.options.creationRuntime.identity.sessionId
        )
          throw new Error("Managed child publication must use the YA identity");
        // Make the routing decision synchronous with Process learning the YA
        // session id. A SIGHUP can arrive while the two remote binds await.
        hostedSessionIds.set(this.runtime.runtimeId, sessionId);
        setRuntimeSession(this.runtime.runtimeId, sessionId);
        await this.rpc(
          "publishAgentctlSessionId",
          sessionPublicationArgs(
            sessionId,
            this.options,
            browserDebugEnvironment,
          ),
        );
        // The managed host already claimed P before startup; only the worker's
        // scoped evidence may establish N. Public publication is not a bind.
        if (this.options.creationRuntime || binding) return;
        const bound = await requestHost<HostedProviderRuntimeInfo>("bind", {
          runtimeId: this.runtime.runtimeId,
          sessionId,
        });
        rememberRuntime(bound);
      },
      ...(capabilities.steer
        ? {
            steerUsesMessageQueue: capabilities.steerUsesMessageQueue,
            steer: async (message) => {
              if (capabilities.steerUsesMessageQueue)
                this.queue.trackSteer(message);
              else this.queue.awaitNativeSteer(message);
              try {
                const steered = await this.rpc<boolean>("steer", [message]);
                if (!steered && message.uuid)
                  this.queue.removeAccepted([message.uuid]);
                return steered;
              } catch (error) {
                if (message.uuid) this.queue.removeAccepted([message.uuid]);
                throw error;
              }
            },
          }
        : {}),
      ...(capabilities.appendConversationContext
        ? {
            appendConversationContext: (turns) =>
              this.rpc<boolean>("appendConversationContext", [turns]),
          }
        : {}),
      ...(capabilities.instructionRestoration
        ? {
            configureInstructionRestoration: (
              control: import("./types.js").InstructionRestorationControl,
            ) => this.rpc<void>("configureInstructionRestoration", [control]),
            forceReadInstructions: (paths: readonly string[]) =>
              this.rpc<"native-history" | "user-turn">(
                "forceReadInstructions",
                [paths],
              ),
          }
        : {}),
      ...(capabilities.setMaxThinkingTokens
        ? {
            setMaxThinkingTokens: (tokens) =>
              this.rpc("setMaxThinkingTokens", [tokens]),
          }
        : {}),
      ...(capabilities.setEffort
        ? { setEffort: (effort) => this.rpc("setEffort", [effort]) }
        : {}),
      ...(capabilities.effortUpdatesActiveTurn
        ? { effortUpdatesActiveTurn: true }
        : {}),
      ...(capabilities.setServiceTier
        ? {
            setServiceTier: (serviceTier) =>
              this.rpc("setServiceTier", [serviceTier ?? null]),
          }
        : {}),
      ...(capabilities.setSessionOptions
        ? {
            setSessionOptions: (options) =>
              this.rpc<ProviderSessionOptionsUpdateResult>(
                "setSessionOptions",
                [options],
              ),
          }
        : {}),
      ...(capabilities.interrupt
        ? { interrupt: (source) => this.rpc("interrupt", [source]) }
        : {}),
      ...(capabilities.supportedModels
        ? { supportedModels: () => this.rpc("supportedModels") }
        : {}),
      ...(capabilities.supportedCommands
        ? { supportedCommands: () => this.rpc("supportedCommands") }
        : {}),
      ...(capabilities.getContextBreakdown
        ? { getContextBreakdown: () => this.rpc("getContextBreakdown") }
        : {}),
      ...(capabilities.setModel
        ? { setModel: (model) => this.rpc("setModel", [model]) }
        : {}),
      ...(capabilities.runProviderCommand
        ? {
            runProviderCommand: (command, argument) =>
              this.rpc("runProviderCommand", [command, argument]),
          }
        : {}),
    };
  }
}
