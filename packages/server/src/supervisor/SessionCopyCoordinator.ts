import { getLogger } from "../logging/logger.js";
import type { EffectiveSessionLaunchSettingsValue } from "../metadata/index.js";
import {
  resolveInheritedForkModel,
  type AgentProvider,
  type ProviderForkResult,
  type ProviderForkSource,
  type SummaryGenerationRequest,
  type SummaryGenerationResult,
} from "../sdk/providers/types.js";
import type { PermissionMode } from "../sdk/types.js";
import type { PrepareSessionSandboxOptions } from "../session-sandbox.js";
import type {
  CreationAttemptFence,
  SavedSessionCreation,
  SessionCreationStore,
} from "../sessions/SessionCreationStore.js";
import type { NativeSessionNamespace } from "../sessions/SessionIdentityStore.js";
import { discardForkedTranscript } from "../sessions/discard-forked-transcript.js";
import { registerForkedSessionFile } from "../sessions/fork-discovery.js";
import { assertClaudeCopyRoot, cloneClaudeSession } from "../sessions/fork.js";
import { snapshotCreationLaunch } from "../sessions/session-creation-launch.js";
import type { SessionActivationCoordinator } from "./SessionActivationCoordinator.js";
import type { ModelSettings } from "./model-settings.js";
import { prepareProviderSessionSandbox } from "./provider-launch-admission.js";
import {
  ForkSettingsPersistenceError,
  type SessionCopyOptions,
  type SessionCopyResult,
} from "./session-copy-types.js";
import { assertWorktreeOf, authorizeInWorktree } from "./creation-worktree.js";
import {
  inheritSuccessorLaunchSettings,
  type SuccessorLaunchOverrides,
} from "./sessionLaunchInheritance.js";
import type { SupervisorOptions } from "./supervisor-options.js";
import { encodeProjectId } from "./types.js";
import {
  isYaSessionId,
  nativeSessionRef,
  parseNativeSessionId,
  parseYaSessionId,
  type ProviderName,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

type SessionCopyKind = "fork" | "clone";
type CopyCreation = NonNullable<SessionCopyOptions["creation"]>;
type CopySandbox = Awaited<ReturnType<typeof prepareProviderSessionSandbox>>;

export interface SupervisorCopyHost
  extends Pick<
    SupervisorOptions,
    | "onSessionSummary"
    | "resolveNativeSessionSource"
    | "sandboxStateRoot"
    | "sessionMetadataService"
  > {
  defaultPermissionMode: PermissionMode;
  snapshotLaunchSettings: SessionActivationCoordinator["snapshotLaunchSettings"];
  resolveProvider(modelSettings?: ModelSettings): AgentProvider | null;
  assertRouterBindingInheritable(sourceSessionId: string): void;
  inheritRouterBinding(
    sourceSessionId: string,
    childSessionId: string,
    discard: () => Promise<void>,
  ): Promise<void>;
  newSessionSandboxOptions(
    provider: ProviderName,
    projectPath: string,
    modelSettings: ModelSettings | undefined,
    resumeSessionId: string | undefined,
  ): PrepareSessionSandboxOptions;
  /** Join a concurrent retry of the same admitted copy. */
  coalesceCreation<T>(
    purpose: "copy",
    fence: CreationAttemptFence,
    start: () => Promise<T>,
  ): Promise<T>;
  runCreationAttempt<T>(
    fence: CreationAttemptFence,
    execute: (
      saved: SavedSessionCreation,
      beginDispatch: DispatchedCopy["beginDispatch"],
    ) => Promise<T>,
  ): Promise<T>;
  emitSessionForked(
    sessionId: string,
    sourceSessionId: string,
    location: { projectPath: string },
  ): void;
}

/** One copy's resolved source, provider and settings. */
interface SessionCopyPlan {
  options: SessionCopyOptions;
  kind: SessionCopyKind;
  provider: AgentProvider;
  nativeSource: ProviderForkSource | undefined;
  nativeSessionId: ReturnType<typeof parseNativeSessionId>;
  launchSettings: EffectiveSessionLaunchSettingsValue;
  pendingCut: string | undefined;
}

interface AdmittedCopy {
  saved: SavedSessionCreation;
  store: SessionCreationStore;
  creation: CopyCreation;
}

interface DispatchedCopy extends AdmittedCopy {
  beginDispatch(namespace: NativeSessionNamespace): CreationAttemptFence;
}

/** A retried request keeps the source and settings it was first saved with. */
function savedCopyPlan(
  requested: SessionCopyPlan,
  saved: SavedSessionCreation,
): SessionCopyPlan {
  const request = saved.request;
  const copy = request?.copy;
  if (!request || !copy) return requested;
  return {
    ...requested,
    options: {
      ...requested.options,
      sessionId: copy.sourceSessionId,
      initialPrompt: request.message,
      projectPath: request.projectPath,
      worktreeOf: request.worktreePath ? request.projectId : undefined,
      worktreeOwner: request.worktreeOwner,
      upToMessageId: copy.upToMessageId,
      boundary: copy.boundary,
      title: copy.title,
      sandboxLevel: request.launch?.sandboxLevel,
      sandboxNetworkFirewall: request.launch?.sandboxNetworkFirewall,
      sandboxStateKey: request.launch?.sandboxStateKey,
    },
    nativeSource: copy.source,
    nativeSessionId: copy.source.native.id,
    launchSettings: request.settings,
  };
}

async function copyNativeTranscript(
  plan: SessionCopyPlan,
  sessionSandbox: CopySandbox,
  savedSessionId: string | undefined,
): Promise<{ fork: ProviderForkResult; entries?: number }> {
  const { options, provider, nativeSource, nativeSessionId } = plan;
  if (plan.kind === "clone")
    return cloneNativeTranscript(plan, sessionSandbox, savedSessionId);
  const fork = await provider.forkSession!({
    nativeSessionId,
    ...(nativeSource ? { nativeSource } : {}),
    cwd: options.projectPath,
    upToMessageId: options.upToMessageId ?? plan.pendingCut,
    boundary: options.boundary,
    title: options.title,
    sessionSandbox,
    launchSettings: plan.launchSettings,
  });
  return { fork };
}

async function cloneNativeTranscript(
  { nativeSource, nativeSessionId }: SessionCopyPlan,
  sessionSandbox: CopySandbox,
  savedSessionId: string | undefined,
): Promise<{ fork: ProviderForkResult; entries: number }> {
  if (!nativeSource) throw new Error("Clone requires its exact native source");
  const directory = sessionSandbox
    ? await sessionSandbox.openTranscriptDirectory()
    : undefined;
  try {
    const result = await cloneClaudeSession(
      directory
        ? `/proc/self/fd/${directory.fd}`
        : nativeSource.native.storageScope,
      nativeSessionId,
      savedSessionId,
    );
    const nativeId = parseNativeSessionId(result.newSessionId);
    return {
      entries: result.entries,
      fork: {
        nativeSessionId: nativeId,
        copyBoundary: result.copyBoundary,
        native: nativeSessionRef(
          "claude",
          nativeSource.native.storageScope,
          nativeId,
        ),
        filePath: join(nativeSource.native.storageScope, nativeId + ".jsonl"),
        transcriptProjectId: nativeSource.projectId,
      },
    };
  } finally {
    await directory?.close();
  }
}

/**
 * Forks and clones session transcripts through their provider: source
 * resolution, inherited launch settings, durable copy admission, and the
 * child's identity, router pin and project records.
 */
export class SessionCopyCoordinator {
  constructor(private readonly host: SupervisorCopyHost) {}

  private async nativeForkSource(
    sessionId: string,
    projectPath: string,
    provider: ProviderName,
  ): Promise<ProviderForkSource | undefined> {
    const source = await this.host.resolveNativeSessionSource?.(
      sessionId,
      projectPath,
      provider,
    );
    if (!source) return undefined;
    if (!source.filePath)
      throw new Error("Session native fork transcript is missing");
    return { ...source, filePath: source.filePath };
  }

  async copySession(
    options: SessionCopyOptions,
    kind: SessionCopyKind,
  ): Promise<SessionCopyResult> {
    if (
      this.host.sessionMetadataService?.getMetadata(options.sessionId)?.executor
    ) {
      throw new Error(
        "SSH executors have been removed; this session cannot be forked locally",
      );
    }
    const provider = this.copyProvider(options, kind);
    const nativeSource = await this.nativeForkSource(
      options.sessionId,
      options.projectPath,
      provider.name,
    );
    if (
      !nativeSource &&
      isYaSessionId(options.sessionId) &&
      this.host.sessionMetadataService?.identities?.resolveYa(options.sessionId)
    ) {
      throw new Error(
        "Stored session source cannot be forked without native resolution",
      );
    }
    // Retained standalone/legacy provider entry, only after excluding stored YA identity.
    const nativeSessionId =
      nativeSource?.native.id ?? parseNativeSessionId(options.sessionId);
    const launchSettings = await this.copyLaunchSettings(
      options,
      provider.name,
    );
    // A full copy of a session whose rewind has not yet been applied would
    // carry the dropped tail as its own tip and resume the dropped branch.
    // The SDK fork slices by file position and remaps uuids, so the rewind
    // records cannot travel with it; slicing at the cut yields exactly the
    // kept prefix instead (topics/session-rewind.md).
    const pendingCut =
      !options.upToMessageId && !options.boundary
        ? this.host.sessionMetadataService?.getPendingRewind?.(
            options.sessionId,
          )?.cutMessageId
        : undefined;
    const requested: SessionCopyPlan = {
      options,
      kind,
      provider,
      nativeSource,
      nativeSessionId,
      launchSettings,
      pendingCut,
    };
    const store = this.host.sessionMetadataService?.creations;
    if (!store) return this.executeCopy(requested);
    if (!options.creation)
      throw new Error("Transcript copies require trusted creation context");
    if (!nativeSource)
      throw new Error("Transcript copies require their exact native source");
    const saved = this.admitCopy(
      requested,
      store,
      options.creation,
      nativeSource,
    );
    const plan = savedCopyPlan(requested, saved);
    return this.host.coalesceCreation("copy", saved.attempt, () =>
      this.executeSavedCopy(plan, {
        saved,
        store,
        creation: options.creation!,
      }),
    );
  }

  private copyProvider(
    options: SessionCopyOptions,
    kind: SessionCopyKind,
  ): AgentProvider {
    const provider = this.host.resolveProvider(
      options.providerName ? { providerName: options.providerName } : undefined,
    );
    if (!provider) {
      throw new Error("provider is not available");
    }
    if (typeof provider.forkSession !== "function" && !(kind === "clone")) {
      throw new Error(`${provider.name} does not support transcript fork`);
    }
    if (
      kind === "clone" &&
      !["claude", "claude-gateway", "claude-ollama"].includes(provider.name)
    )
      throw new Error("Full JSONL cloning requires Claude");
    return provider;
  }

  private async copyLaunchSettings(
    options: SessionCopyOptions,
    providerName: ProviderName,
  ): Promise<EffectiveSessionLaunchSettingsValue> {
    if (!options.launchSettings)
      return this.resolveForkLaunchSettings(
        options.sessionId,
        options.projectPath,
        providerName,
        options.launchOverrides,
      );
    if (!options.launchOverrides) return options.launchSettings;
    const launch = inheritSuccessorLaunchSettings(
      options.launchSettings,
      { sameProvider: true },
      options.launchOverrides,
    );
    return {
      permissionMode: launch.permissionMode ?? this.host.defaultPermissionMode,
      requestedModel: launch.requestedModel ?? null,
      serviceTier: launch.serviceTier ?? null,
      thinking: launch.thinking ?? null,
      effort: launch.effort ?? null,
    };
  }

  /** Save the copy's intent before any transcript is written. */
  private admitCopy(
    plan: SessionCopyPlan,
    store: SessionCreationStore,
    creation: CopyCreation,
    nativeSource: ProviderForkSource,
  ): SavedSessionCreation {
    const { options, kind, provider, launchSettings, pendingCut } = plan;
    const source = this.host.sessionMetadataService?.getMetadata(
      options.sessionId,
    );
    return store.admit({
      requestId: creation.requestId ?? randomUUID(),
      context: creation.context,
      request: {
        provider: provider.name,
        projectId: options.worktreeOf ?? encodeProjectId(options.projectPath),
        projectPath: options.projectPath,
        ...(options.worktreeOf ? { worktreePath: options.projectPath } : {}),
        worktreeOwner: options.worktreeOwner,
        message: options.initialPrompt ?? "",
        intent: "copy",
        settings: launchSettings,
        launch: snapshotCreationLaunch({
          promptSuggestionMode:
            creation.context.source.kind === "internal"
              ? "off"
              : source?.promptSuggestionMode,
          recapAfterSeconds: source?.recapAfterSeconds,
          recapMode:
            creation.context.source.kind === "internal"
              ? "off"
              : source?.recapMode,
          sandboxLevel: options.sandboxLevel,
          sandboxNetworkFirewall: options.sandboxNetworkFirewall,
          sandboxStateKey: options.sandboxStateKey,
        }),
        copy: {
          kind: kind === "clone" ? "clone" : "fork",
          sourceSessionId: options.sessionId,
          source: nativeSource,
          upToMessageId: options.upToMessageId ?? pendingCut,
          boundary: options.boundary,
          title: options.title,
        },
        lineage: creation.lineage,
      },
    });
  }

  private async executeSavedCopy(
    plan: SessionCopyPlan,
    admitted: AdmittedCopy,
  ): Promise<SessionCopyResult> {
    const { options, kind, launchSettings } = plan;
    const { saved, store, creation } = admitted;
    if (saved.attempt.state !== "saved") {
      await creation.authorize(store.assertCurrent(saved.attempt));
      await creation.onAccepted?.(store.assertCurrent(saved.attempt));
      if (saved.attempt.state === "bound")
        return {
          sessionId: saved.sessionId,
          launchSettings,
          entries: kind === "clone" ? Number.MAX_SAFE_INTEGER : undefined,
          sandboxStateKey: options.sandboxStateKey,
        };
      throw new ForkSettingsPersistenceError(
        saved.sessionId,
        undefined,
        `Saved transcript copy ${saved.sessionId} requires recovery; it will not be copied again.`,
      );
    }
    try {
      return await this.host.runCreationAttempt(
        saved.attempt,
        async (_saved, begin) => {
          await creation.onAccepted?.(store.assertCurrent(saved.attempt));
          return this.executeCopy(plan, { ...admitted, beginDispatch: begin });
        },
      );
    } catch (error) {
      if (error instanceof ForkSettingsPersistenceError) throw error;
      throw new ForkSettingsPersistenceError(
        saved.sessionId,
        error,
        `Transcript copy did not complete: ${error instanceof Error ? error.message : "native copy failed"}. Session ${saved.sessionId} retains its saved intent; the source is unchanged.`,
      );
    }
  }

  private async executeCopy(
    plan: SessionCopyPlan,
    dispatch?: DispatchedCopy,
  ): Promise<SessionCopyResult> {
    const { options, kind, provider, nativeSource, launchSettings } = plan;
    const authorize =
      dispatch &&
      authorizeInWorktree(
        this.host.sessionMetadataService,
        dispatch.creation.authorize,
      );
    await authorize?.(dispatch!.store.assertCurrent(dispatch!.saved.attempt));
    const sessionSandbox = await prepareProviderSessionSandbox({
      instructions: this.host.newSessionSandboxOptions(
        provider.name,
        options.projectPath,
        undefined,
        options.sessionId,
      ).instructions,
      level: options.sandboxLevel,
      networkFirewall: options.sandboxNetworkFirewall,
      provider: provider.name,
      projectPath: options.projectPath,
      stateKey: options.sandboxStateKey,
      stateRoot: this.host.sandboxStateRoot,
    });
    if (kind === "clone" && !sessionSandbox && nativeSource)
      await assertClaudeCopyRoot(nativeSource.native.storageScope);
    this.host.assertRouterBindingInheritable(options.sessionId);
    let fence: CreationAttemptFence | undefined;
    if (dispatch) {
      if (
        sessionSandbox &&
        sessionSandbox.transcriptDir !== nativeSource!.native.storageScope
      )
        throw new Error("Copy sandbox does not match its native source");
      fence = dispatch.beginDispatch(nativeSource!.native);
      await authorize!(dispatch.store.assertCurrent(fence));
    }
    const { fork, entries } = await copyNativeTranscript(
      plan,
      sessionSandbox,
      dispatch?.saved.sessionId,
    );
    const childId = this.copiedSessionId(plan, fork, dispatch?.saved);
    registerForkedSessionFile(
      provider.name,
      fork.nativeSessionId,
      fork.filePath,
    );
    await this.host.inheritRouterBinding(options.sessionId, childId, () =>
      discardForkedTranscript(fork.nativeSessionId, fork.filePath),
    );
    try {
      if (dispatch) {
        if (!fork.native)
          throw new Error("Transcript copy lacks native result evidence");
        dispatch.store.bindNative(fence!, fork.native, fork.copyBoundary);
      } else {
        this.adoptCopiedIdentity(plan, fork, childId);
      }
      await this.recordCopyPlace(plan, fork, childId, sessionSandbox);
    } catch (error) {
      throw new ForkSettingsPersistenceError(childId, error);
    }
    this.host.emitSessionForked(childId, options.sessionId, {
      projectPath: options.projectPath,
    });
    await this.recordForkLaunchSettings(childId, launchSettings);
    return {
      sessionId: childId,
      entries,
      sandboxStateKey: sessionSandbox?.stateKey,
      sessionSandbox,
      launchSettings,
      ...(fork.gatewayRoute ? { gatewayRoute: fork.gatewayRoute } : {}),
    };
  }

  /** The child's public id, once the provider's result proves consistent. */
  private copiedSessionId(
    plan: SessionCopyPlan,
    fork: ProviderForkResult,
    saved: SavedSessionCreation | undefined,
  ): string {
    if (fork.nativeSessionId === plan.nativeSessionId)
      throw new Error("Provider fork reused its source native id");
    if (fork.native && fork.native.id !== fork.nativeSessionId)
      throw new Error("Provider fork returned inconsistent native identity");
    const identities = this.host.sessionMetadataService?.identities;
    return (
      saved?.sessionId ??
      (fork.native
        ? identities?.lookupNative(fork.native)?.sessionId
        : undefined) ??
      parseYaSessionId(fork.nativeSessionId)
    );
  }

  private adoptCopiedIdentity(
    { options, provider }: SessionCopyPlan,
    fork: ProviderForkResult,
    childId: string,
  ): void {
    const identities = this.host.sessionMetadataService?.identities;
    if (!fork.native || !identities) return;
    const adopted = identities.adoptCopiedNative({
      native: fork.native,
      provider: provider.name,
      projectId:
        fork.transcriptProjectId ?? encodeProjectId(options.projectPath),
      createdAt: new Date().toISOString(),
    });
    if (adopted.sessionId !== childId)
      throw new Error("Fork child identity changed during account inheritance");
  }

  /** Save the project a copy is filed under and the sandbox it keeps. */
  private async recordCopyPlace(
    { options, provider }: SessionCopyPlan,
    fork: ProviderForkResult,
    childId: string,
    sessionSandbox: CopySandbox,
  ): Promise<void> {
    const workingProjectId =
      options.worktreeOf ?? encodeProjectId(options.projectPath);
    if (
      fork.transcriptProjectId &&
      fork.transcriptProjectId !== workingProjectId
    )
      await this.host.sessionMetadataService?.setWorkingProject(
        childId,
        workingProjectId,
        fork.transcriptProjectId,
      );
    // Given its project, save the routes' old record at any level.
    if (sessionSandbox || options.workingProjectId)
      await this.host.sessionMetadataService?.setSessionSandbox(childId, {
        level: sessionSandbox ? "project-write" : "none",
        networkFirewall: options.sandboxNetworkFirewall !== false,
        stateKey: sessionSandbox?.stateKey ?? options.sandboxStateKey,
        projectPath: options.workingProjectId
          ? options.projectPath
          : sessionSandbox!.projectPath,
        projectId: options.workingProjectId ?? workingProjectId,
        ...(sessionSandbox ? { provider: provider.name } : {}),
      });
  }

  async resolveForkLaunchSettings(
    sessionId: string,
    projectPath: string,
    providerName: ProviderName,
    overrides: SuccessorLaunchOverrides = {},
  ): Promise<EffectiveSessionLaunchSettingsValue> {
    const projectId =
      this.host.sessionMetadataService?.getMetadata(sessionId)
        ?.workingProjectId ?? encodeProjectId(projectPath);
    const source = await this.host.snapshotLaunchSettings(
      projectId,
      sessionId,
      providerName,
    );
    let model = resolveInheritedForkModel(source.requestedModel ?? undefined);
    if (!model && providerName !== "codex-oss") {
      const summary = await this.host.onSessionSummary?.(sessionId, projectId);
      model = resolveInheritedForkModel(undefined, summary?.model);
    }
    const launch = inheritSuccessorLaunchSettings(
      source,
      { sameProvider: true },
      {
        ...overrides,
        requestedModel: overrides.requestedModel ?? model,
      },
    );
    return {
      permissionMode: launch.permissionMode ?? this.host.defaultPermissionMode,
      requestedModel: launch.requestedModel ?? null,
      serviceTier: launch.serviceTier ?? null,
      thinking: launch.thinking ?? null,
      effort: launch.effort ?? null,
    };
  }

  async recordForkLaunchSettings(
    sessionId: string,
    settings: EffectiveSessionLaunchSettingsValue,
  ): Promise<void> {
    try {
      await this.host.sessionMetadataService?.recordEffectiveLaunchSettings(
        sessionId,
        settings,
      );
    } catch (error) {
      getLogger().error(
        {
          event: "session_fork_settings_save_failed",
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        },
        "A transcript child was created, but its settings could not be saved",
      );
      throw new ForkSettingsPersistenceError(sessionId, error);
    }
  }

  /** `worktreeOwner` is the project the caller found `cwd` a worktree of. */
  async generateSummary(
    providerName: ProviderName | undefined,
    request: SummaryGenerationRequest<string>,
    worktreeOwner?: UrlProjectId,
  ): Promise<SummaryGenerationResult> {
    const provider = this.host.resolveProvider(
      providerName ? { providerName } : undefined,
    );
    if (!provider) {
      throw new Error("provider is not available");
    }
    if (typeof provider.generateSummary !== "function") {
      throw new Error(`${provider.name} does not support summary generation`);
    }
    if (request.strategy === "side-session")
      return provider.generateSummary(request);
    if (request.signal?.aborted)
      throw new DOMException("Summary generation cancelled", "AbortError");
    const nativeSource = await this.nativeForkSource(
      request.generatorSessionId,
      request.cwd,
      provider.name,
    );
    // The last wait before the provider starts in `cwd`.
    await assertWorktreeOf(worktreeOwner, request.cwd);
    if (request.signal?.aborted)
      throw new DOMException("Summary generation cancelled", "AbortError");
    // Production resolves actual native source facts. Legacy stand-alone owners
    // without that callback retain equal-id operation only for unclaimed ids.
    if (
      !nativeSource &&
      isYaSessionId(request.generatorSessionId) &&
      this.host.sessionMetadataService?.identities?.resolveYa(
        request.generatorSessionId,
      )
    )
      throw new Error("Summary generator has no qualified native source");
    return provider.generateSummary({
      ...request,
      generatorSessionId:
        nativeSource?.native.id ??
        parseNativeSessionId(request.generatorSessionId),
      nativeSource,
    });
  }
}
