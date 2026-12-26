import {
  type PermissionRules,
  type PromptSuggestionMode,
  type ProviderName,
  type RecapMode,
  type SessionSandboxLevel,
  type UrlProjectId,
  isThinkingOption,
  isUrlProjectId,
  isYaSessionId,
  parseTaskBoundary,
} from "@yep-anywhere/shared";
import { submitWebTask, type TaskRewind } from "./task-boundary.js";
import type { Context, Hono } from "hono";
import { getLogger } from "../logging/logger.js";
import type {
  SessionMetadata,
  SessionMetadataService,
} from "../metadata/index.js";
import { memoryRefusalResponse } from "../middleware/error-handler.js";
import { missingProjectFolder } from "../projects/launch-project.js";
import type { ProjectScanner } from "../projects/scanner.js";
import {
  type CreateSessionBody,
  type StartSessionBody,
  hasSessionMessageContent,
  parseOptionalJsonObjectBody,
  permissionModeError,
  namesRouterSelection,
} from "./session-launch-request.js";
import { refusedLaunchResponse } from "./session-launch-refusal.js";
import {
  type LaunchResult,
  settleLaunch,
} from "../sessions/session-launch-outcome.js";
import {
  type createSessionLaunchSettings,
  retiredExecutorError,
} from "../sessions/session-launch-settings.js";
import { persistedSandboxNetworkFirewall } from "../sessions/session-sandbox-inheritance.js";
import { parseSessionSandboxLevel } from "./session-sandbox-settings.js";
import type { UserMessage } from "../sdk/types.js";
import { getSessionSandboxSettingsError } from "../session-sandbox.js";
import type { ProjectQueueScheduler } from "../services/ProjectQueueScheduler.js";
import { getProvider } from "../sdk/providers/index.js";
import { ProviderMemoryCapacityError } from "../sdk/providers/provider-memory-budget.mjs";
import {
  isUnsupportedProvider,
  UNSUPPORTED_PROVIDER_MESSAGE,
  UnsupportedProviderError,
} from "../sdk/providers/unsupported-provider.js";
import { requestAdmissionTier } from "../supervisor/launch-admission-tier.js";
import type { Process } from "../supervisor/Process.js";
import { sessionLaunchPlace } from "../supervisor/session-launch-folder.js";
import type {
  SessionReactivationOverrides,
  Supervisor,
} from "../supervisor/Supervisor.js";
import type { ResumeMode } from "../supervisor/resume-compaction.js";
import {
  RetryableSessionLaunchError,
  SessionConfigurationConflictError,
} from "../supervisor/Supervisor.js";
import { ResumeCompactionError } from "../supervisor/resume-compaction.js";
import { SessionMessageRejectedError } from "../supervisor/session-launch-contract.js";
import {
  buildUserMessageMetadata,
  normalizeOptionalServiceTier,
  parseHelperSettings,
  parseOptionalResumeMode,
} from "./session-request-helpers.js";
import {
  type CompactModelSettingsDeps,
  resolveCompactModelSettings,
} from "../sessions/session-compact-thresholds.js";
import {
  type ClaudeResumeApiErrorBlocker,
  getClaudeResumeBlockerFromReader,
} from "./session-claude-resume-guard.js";
import {
  type SessionProviderResolutionDeps,
  isClaudeSdkProviderName,
  providerResolutionDeps,
} from "./session-provider-resolution.js";
import { buildThinkingOptions } from "./session-thinking-options.js";
import {
  actingUsername,
  applyLimitedResumePolicy,
} from "../auth/limitedLaunchPolicy.js";
import type { UserUsageService } from "../auth/UserUsageService.js";
import {
  type ExistingSessionIdentity,
  continueAfterDeletedClaudeWorktree,
  forgetDeletedClaudeWorktree,
  resolveExistingSessionIdentity,
} from "./session-existing-identity.js";
import type { SessionReaderFactory } from "../sessions/types.js";
import type { ModelSettings } from "../supervisor/model-settings.js";
import { listedProjectId } from "../metadata/session-working-project.js";

const REACTIVATE_SHOW_THINKING_OPTIONS: ReadonlySet<unknown> = new Set([
  "default",
  "on",
  "off",
]);

function isPermissionRules(value: unknown): value is PermissionRules {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const rules = value as Record<string, unknown>;
  return ["allow", "deny"].every((field) => {
    const patterns = rules[field];
    return (
      patterns === undefined ||
      (Array.isArray(patterns) &&
        patterns.every((pattern) => typeof pattern === "string"))
    );
  });
}

/** Checked before resolution, which reports an unsupported session as missing. */
function savedProviderUnsupported(
  deps: Pick<SessionResumeRouteDeps, "sessionMetadataService">,
  sessionId: string,
): boolean {
  const metadata = deps.sessionMetadataService;
  return (
    isUnsupportedProvider(metadata?.getMetadata?.(sessionId)?.provider) ||
    (isYaSessionId(sessionId) &&
      isUnsupportedProvider(
        metadata?.identities?.resolveYa(sessionId)?.provider,
      ))
  );
}

function parseOptionalReactivateSessionBody(
  rawBody: string,
): { body: CreateSessionBody } | { error: string } {
  const parsed = parseOptionalJsonObjectBody(rawBody);
  if ("error" in parsed) return parsed;
  const body = parsed.body;

  if (Object.hasOwn(body, "model") && typeof body.model !== "string") {
    return { error: "model must be a string" };
  }
  if (
    Object.hasOwn(body, "provider") &&
    (typeof body.provider !== "string" ||
      !getProvider(body.provider as ProviderName))
  ) {
    return { error: "Invalid provider" };
  }
  if (
    Object.hasOwn(body, "serviceTier") &&
    body.serviceTier !== undefined &&
    body.serviceTier !== null &&
    body.serviceTier !== "" &&
    normalizeOptionalServiceTier(body.serviceTier) === undefined
  ) {
    return { error: "serviceTier must be a valid tier name" };
  }
  if (Object.hasOwn(body, "thinking") && !isThinkingOption(body.thinking)) {
    return { error: "Invalid thinking option" };
  }
  if (
    Object.hasOwn(body, "showThinking") &&
    !REACTIVATE_SHOW_THINKING_OPTIONS.has(body.showThinking)
  ) {
    return { error: "Invalid showThinking option" };
  }
  if (
    Object.hasOwn(body, "permissions") &&
    body.permissions !== undefined &&
    body.permissions !== null &&
    !isPermissionRules(body.permissions)
  ) {
    return { error: "permissions must contain string allow/deny arrays" };
  }

  return { body: body as CreateSessionBody };
}

/** A reactivate body with every field that needs no session checked. */
function parseReactivateRequest(rawBody: string):
  | {
      body: CreateSessionBody;
      helperSettings: ReturnType<typeof parseHelperSettings>;
    }
  | { error: string } {
  const parsedBody = parseOptionalReactivateSessionBody(rawBody);
  if ("error" in parsedBody) return parsedBody;
  const { body } = parsedBody;
  const modeError = permissionModeError(body.mode);
  if (modeError) return { error: modeError };
  const executorError = retiredExecutorError(body.executor);
  if (executorError) return { error: executorError };
  const helperSettings = parseHelperSettings(body);
  if (helperSettings.error) return { error: helperSettings.error };
  return { body, helperSettings };
}

/**
 * What a reactivate request resolves to: the fields it names, over the
 * session's saved ones for a cold start.
 */
interface ReactivationChoices {
  body: CreateSessionBody;
  metadata: SessionMetadata | undefined;
  providerName: ProviderName;
  requestedModel: string | undefined;
  /** "default" leaves the model to the provider. */
  model: string | undefined;
  /** Settled boundary: named by the request, else saved with the session. */
  sandbox: {
    named: boolean;
    sandboxLevel: SessionSandboxLevel | undefined;
    sandboxNetworkFirewall: boolean;
  };
  recapMode: RecapMode | undefined;
  recapAfterSeconds: number | undefined;
  promptSuggestionMode: PromptSuggestionMode | undefined;
  helperSideModel: string | undefined;
}

function resolveReactivationChoices(
  body: CreateSessionBody,
  helperSettings: ReturnType<typeof parseHelperSettings>,
  requestedSandbox: {
    sandboxLevel: SessionSandboxLevel;
    sandboxNetworkFirewall: boolean;
  },
  metadata: SessionMetadata | undefined,
  providerName: ProviderName,
): ReactivationChoices {
  const requestedModel = Object.hasOwn(body, "model")
    ? body.model
    : metadata?.requestedModel;
  const namesSandbox =
    Object.hasOwn(body, "sandboxLevel") ||
    Object.hasOwn(body, "sandboxNetworkFirewall");
  return {
    body,
    metadata,
    providerName,
    requestedModel,
    model:
      requestedModel && requestedModel !== "default"
        ? requestedModel
        : undefined,
    sandbox: namesSandbox
      ? { named: true, ...requestedSandbox }
      : {
          named: false,
          sandboxLevel: metadata?.sandboxLevel,
          sandboxNetworkFirewall:
            metadata?.sandboxLevel === "project-write" &&
            metadata.sandboxNetworkFirewall !== false,
        },
    recapMode: Object.hasOwn(body, "recapMode")
      ? helperSettings.recapMode
      : metadata?.recapMode,
    recapAfterSeconds: Object.hasOwn(body, "recapAfterSeconds")
      ? helperSettings.recapAfterSeconds
      : metadata?.recapAfterSeconds,
    promptSuggestionMode: Object.hasOwn(body, "promptSuggestionMode")
      ? helperSettings.promptSuggestionMode
      : metadata?.promptSuggestionMode,
    helperSideModel: helperSettings.helperSideModel,
  };
}

/** Settings that only a request can name; nothing saved stands in for them. */
function requestOnlySettings({
  body,
  helperSideModel,
}: ReactivationChoices): ModelSettings {
  return {
    ...(Object.hasOwn(body, "serviceTier")
      ? { serviceTier: normalizeOptionalServiceTier(body.serviceTier) }
      : {}),
    ...(Object.hasOwn(body, "thinking") ? buildThinkingOptions(body) : {}),
    ...(Object.hasOwn(body, "permissions")
      ? { permissions: body.permissions ?? undefined }
      : {}),
    ...(Object.hasOwn(body, "helperSideModel") ? { helperSideModel } : {}),
  };
}

function reactivationSandboxSettings({
  sandbox,
  metadata,
}: ReactivationChoices): ModelSettings {
  return {
    sandboxLevel: sandbox.sandboxLevel,
    sandboxNetworkFirewall: sandbox.sandboxNetworkFirewall,
    sandboxStateKey: metadata?.sandboxStateKey,
  };
}

/** Every setting a stopped session's new process starts with. */
function coldReactivationSettings(
  choices: ReactivationChoices,
  deps: CompactModelSettingsDeps,
  globalInstructions: string | undefined,
): ModelSettings {
  const { metadata, providerName, requestedModel, sandbox } = choices;
  return {
    model: choices.model,
    requestedModel,
    ...requestOnlySettings(choices),
    providerName,
    executor: metadata?.executor,
    ...(sandbox.named || sandbox.sandboxLevel === "project-write"
      ? reactivationSandboxSettings(choices)
      : {}),
    globalInstructions,
    recapAfterSeconds: choices.recapAfterSeconds,
    recapMode: choices.recapMode,
    promptSuggestionMode: choices.promptSuggestionMode,
    ...resolveCompactModelSettings(deps, {
      provider: providerName,
      yaModelId: requestedModel,
    }),
  };
}

/** Only the settings the request named, for a process that is already live. */
function namedReactivationSettings(
  choices: ReactivationChoices,
): ModelSettings {
  const { body } = choices;
  return {
    ...(Object.hasOwn(body, "model")
      ? { model: choices.model, requestedModel: body.model }
      : {}),
    ...requestOnlySettings(choices),
    ...(Object.hasOwn(body, "provider") ? { providerName: body.provider } : {}),
    ...(choices.sandbox.named ? reactivationSandboxSettings(choices) : {}),
    ...(Object.hasOwn(body, "recapMode")
      ? { recapMode: choices.recapMode }
      : {}),
    ...(Object.hasOwn(body, "recapAfterSeconds")
      ? { recapAfterSeconds: choices.recapAfterSeconds }
      : {}),
    ...(Object.hasOwn(body, "promptSuggestionMode")
      ? { promptSuggestionMode: choices.promptSuggestionMode }
      : {}),
  };
}

/** Copies what a limited user's lock replaced into the named overrides. */
function carryLockedSettings(
  overrides: ModelSettings,
  locked: ModelSettings,
): void {
  for (const field of [
    "model",
    "requestedModel",
    "thinking",
    "effort",
  ] as const) {
    if (Object.hasOwn(overrides, field)) {
      (overrides as Record<string, unknown>)[field] = locked[field];
    }
  }
}

function reactivationFailureResponse(c: Context, error: unknown) {
  if (error instanceof ProviderMemoryCapacityError)
    return memoryRefusalResponse(error, c);
  return c.json(
    {
      error:
        error instanceof Error ? error.message : "Failed to reactivate session",
    },
    error instanceof SessionConfigurationConflictError ? 409 : 503,
  );
}

/** A resume body with every field that needs no session checked. */
async function readResumeRequest(c: Context): Promise<
  | {
      body: StartSessionBody & { message: string };
      helperSettings: ReturnType<typeof parseHelperSettings>;
      resumeMode: ResumeMode;
    }
  | { error: string }
> {
  let body: StartSessionBody;
  try {
    body = await c.req.json<StartSessionBody>();
  } catch {
    return { error: "Invalid JSON body" };
  }

  if (namesRouterSelection(body)) {
    return {
      error:
        "Router account selection is only supported when creating a session; resumed sessions retain their pin",
    };
  }
  const modeError = permissionModeError(body.mode);
  if (modeError) return { error: modeError };
  if (!hasSessionMessageContent(body)) {
    return { error: "Message is required" };
  }
  const executorError = retiredExecutorError(body.executor);
  if (executorError) return { error: executorError };
  const helperSettings = parseHelperSettings(body);
  if (helperSettings.error) return { error: helperSettings.error };
  const parsedResumeMode = parseOptionalResumeMode(body.resumeMode);
  if (parsedResumeMode.error) return { error: parsedResumeMode.error };
  return {
    body,
    helperSettings,
    resumeMode: parsedResumeMode.resumeMode ?? "full",
  };
}

/** A resume may restate the session's settled sandbox, never change it. */
function changedSandboxRefusal(
  body: StartSessionBody,
  metadata: SessionMetadata | undefined,
): { error: string; status: 400 | 409 } | undefined {
  if (
    body.sandboxLevel === undefined &&
    body.sandboxNetworkFirewall === undefined
  ) {
    return undefined;
  }
  const settledLevel = metadata?.sandboxLevel ?? "none";
  const settledNetworkFirewall = persistedSandboxNetworkFirewall(metadata);
  const requested = parseSessionSandboxLevel(
    body.sandboxLevel,
    body.sandboxNetworkFirewall,
    settledLevel,
    settledNetworkFirewall,
  );
  if ("error" in requested) return { error: requested.error, status: 400 };
  if (
    requested.sandboxLevel === settledLevel &&
    requested.sandboxNetworkFirewall === settledNetworkFirewall
  ) {
    return undefined;
  }
  return {
    error:
      "The session sandbox boundary is settled at creation and cannot change on resume",
    status: 409,
  };
}

/** Names the launch in every log line a resume writes. */
interface ResumeLogContext {
  sessionId: string;
  projectId: UrlProjectId;
  providerName: ProviderName;
}

/**
 * The API error the session's transcript ends in, if any. A failed check is
 * logged and does not stop the resume.
 */
async function findClaudeResumeBlocker(
  deps: Pick<
    SessionResumeRouteDeps,
    "readerFactory" | "sessionMetadataService"
  >,
  sessionId: string,
  identity: ExistingSessionIdentity,
  logContext: ResumeLogContext,
): Promise<ClaudeResumeApiErrorBlocker | null> {
  let blocker: ClaudeResumeApiErrorBlocker | null;
  try {
    blocker = await getClaudeResumeBlockerFromReader(
      deps.readerFactory(
        { ...identity.transcriptProject, provider: identity.provider },
        identity.native,
      ),
      identity.native?.id ?? sessionId,
      identity.transcriptProjectId,
      {
        // The detail read's records, so both use one saved index.
        rewindRecords:
          deps.sessionMetadataService?.getRewindRecords?.(sessionId),
      },
    );
  } catch (error) {
    getLogger().warn(
      {
        event: "claude_resume_api_error_check_failed",
        ...logContext,
        error: error instanceof Error ? error.message : String(error),
      },
      "Failed to check Claude session for resume-blocking API error",
    );
    return null;
  }
  if (!blocker) return null;

  const { messageId, apiErrorStatus, resumeAtMessageId } = blocker;
  if (resumeAtMessageId) {
    getLogger().info(
      {
        event: "claude_resume_truncated_after_api_error",
        ...logContext,
        messageId,
        apiErrorStatus,
        resumeSessionAt: resumeAtMessageId,
      },
      "Resuming Claude session before SDK API-error tail",
    );
  } else {
    getLogger().warn(
      {
        event: "claude_resume_blocked_after_api_error",
        ...logContext,
        messageId,
        apiErrorStatus,
      },
      "Blocked Claude provider resume after SDK API-error message",
    );
  }
  return blocker;
}

/** The 409 for a resume the provider refused; undefined for any other error. */
function resumeFailureResponse(
  c: Context,
  error: unknown,
  resumeDiagnostics: Record<string, unknown>,
  logContext: ResumeLogContext,
): Response | undefined {
  if (error instanceof ResumeCompactionError) {
    getLogger().warn(
      {
        event: "resume_compaction_failed",
        ...logContext,
        attempt: error.attempt,
      },
      "Compact-first resume failed",
    );
    return c.json(
      {
        error: error.message,
        recovery: error.recovery,
        resume: { ...resumeDiagnostics, compaction: error.attempt },
      },
      409,
    );
  }
  if (
    error instanceof SessionMessageRejectedError ||
    error instanceof UnsupportedProviderError
  ) {
    return c.json({ error: error.message, reason: error.message }, 409);
  }
  if (error instanceof RetryableSessionLaunchError) {
    getLogger().warn(
      {
        event: "provider_resume_attachment_failed",
        ...logContext,
        error: error.message,
      },
      "Provider resume failed before native session attachment",
    );
    return c.json({ error: error.message }, 409);
  }
  return undefined;
}

/** What the resume and reactivate routes read from the sessions route deps. */
export interface SessionResumeRouteDeps
  extends SessionProviderResolutionDeps,
    CompactModelSettingsDeps {
  supervisor: Supervisor;
  scanner: ProjectScanner;
  readerFactory: SessionReaderFactory;
  sessionMetadataService?: SessionMetadataService;
  projectQueueScheduler?: Pick<
    ProjectQueueScheduler,
    "reserveUserSessionStart"
  >;
  userUsageService?: UserUsageService;
}

/** The sessions route factory's closures the resume routes call. */
export interface SessionResumeRouteClosures {
  taskRewind: TaskRewind;
  buildResumeLaunch: ReturnType<
    typeof createSessionLaunchSettings
  >["buildResumeLaunch"];
  getGlobalInstructions: () => string | undefined;
}

/**
 * `POST .../sessions/:sessionId/resume`, and `POST .../reactivate` with the
 * project-queue admission middleware in front of it. Registered at the
 * routes' old position in the sessions route factory so route and
 * middleware order are unchanged.
 */
export function registerSessionResumeRoutes(
  routes: Hono,
  deps: SessionResumeRouteDeps,
  closures: SessionResumeRouteClosures,
) {
  const { buildResumeLaunch, getGlobalInstructions } = closures;

  // POST /api/projects/:projectId/sessions/:sessionId/resume - Resume session
  routes.post("/projects/:projectId/sessions/:sessionId/resume", async (c) => {
    const projectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    // A missing folder is refused below, once the session is known, so the
    // answer can say its history is intact rather than "not found".
    const requestProject = await deps.scanner.getOrCreateProject(
      projectId,
      undefined,
      { savedSession: true },
    );
    if (!requestProject) {
      return c.json({ error: "Project not found or path does not exist" }, 404);
    }

    const request = await readResumeRequest(c);
    if ("error" in request) return c.json({ error: request.error }, 400);
    const { body, helperSettings, resumeMode } = request;
    const persistedMetadata =
      deps.sessionMetadataService?.getMetadata?.(sessionId);
    const metadataProvider = deps.sessionMetadataService?.getProvider(
      sessionId,
    ) as ProviderName | undefined;
    if (
      isUnsupportedProvider(body.provider) ||
      savedProviderUnsupported(deps, sessionId)
    )
      return c.json({ error: UNSUPPORTED_PROVIDER_MESSAGE }, 409);
    const identity = await continueAfterDeletedClaudeWorktree(
      await resolveExistingSessionIdentity({
        sessionId,
        requestProjectId: projectId,
        preferredProvider: body.provider,
        requestFallbackProvider: requestProject.provider,
        metadata: persistedMetadata,
        folderOptional: true,
        scanner: deps.scanner,
        providerDeps: providerResolutionDeps(deps),
      }),
    );
    if (!identity) {
      return c.json({ error: "Session not found" }, 404);
    }
    const sandboxRefusal = changedSandboxRefusal(body, persistedMetadata);
    if (sandboxRefusal) {
      return c.json({ error: sandboxRefusal.error }, sandboxRefusal.status);
    }

    const serverTimestamp = Date.now();
    const userMessage: UserMessage = {
      text: body.message,
      images: body.images,
      documents: body.documents,
      attachments: body.attachments,
      mode: body.mode,
      tempId: body.tempId,
      metadata: buildUserMessageMetadata(
        body,
        serverTimestamp,
        "direct",
        actingUsername(c),
      ),
    };

    const providerName = body.provider ?? metadataProvider ?? identity.provider;
    const previousProcess = deps.supervisor.getProcessForSession?.(sessionId);
    const resumeDiagnostics = {
      requestedMode: resumeMode,
      provider: providerName,
      previousProcess: previousProcess
        ? {
            processId: previousProcess.id,
            state: previousProcess.state.type,
            provider: previousProcess.provider,
            supportsDynamicCommands: previousProcess.supportsDynamicCommands,
          }
        : null,
    };

    const logContext = { sessionId, projectId, providerName };
    let resumeSessionAt: string | undefined;
    // A recorded same-session rewind is applied by the supervisor at process
    // launch, whichever path starts the process (topics/session-rewind.md);
    // it wins over the API-error truncation below, whose blocker check is
    // skipped here because the dropped tail is already accounted for.
    const pendingRewind =
      deps.sessionMetadataService?.getPendingRewind?.(sessionId);
    if (!pendingRewind && isClaudeSdkProviderName(providerName)) {
      const blocker = await findClaudeResumeBlocker(
        deps,
        sessionId,
        identity,
        logContext,
      );
      if (blocker && !blocker.resumeAtMessageId) {
        return c.json(
          {
            error: blocker.error,
            recovery: blocker.recovery,
            resume: {
              ...resumeDiagnostics,
              blockedReason: "claude-api-error-tail",
            },
          },
          409,
        );
      }
      // Recoverable: resume up to the last good assistant message,
      // dropping the API-error tail, instead of forcing a handoff.
      resumeSessionAt = blocker?.resumeAtMessageId;
    }

    const launch = buildResumeLaunch({
      sessionId,
      providerName,
      workingProjectPath: identity.workingProject.path,
      request: {
        model: body.model,
        serviceTier: normalizeOptionalServiceTier(body.serviceTier),
        ...buildThinkingOptions(body),
        permissions: body.permissions,
        recapMode: helperSettings.recapMode,
        recapAfterSeconds: helperSettings.recapAfterSeconds,
        promptSuggestionMode: helperSettings.promptSuggestionMode,
        helperSideModel: helperSettings.helperSideModel,
        resumeMode,
        resumeSessionAt,
      },
    });
    if ("error" in launch) {
      return c.json({ error: launch.error }, 400);
    }
    const { settings: resumeSettings, projectPath: resumeProjectPath } = launch;
    // A limited user resumes only a sandboxed session, on this host, inside
    // their lock (topics/limited-users.md § Delivery v1).
    const limitedResume = applyLimitedResumePolicy(c, resumeSettings, body);
    if (limitedResume.kind === "error") {
      return c.json({ error: limitedResume.error }, 403);
    }

    // A stopped session starts a new process, which needs its folder.
    const missingFolder = previousProcess
      ? undefined
      : await missingProjectFolder(
          sessionLaunchPlace(
            deps.sessionMetadataService,
            sessionId,
            resumeProjectPath,
          ).folder,
        );
    if (missingFolder) return c.json(missingFolder, 409);

    const task = parseTaskBoundary(body.message);
    if (task)
      return submitWebTask(
        c,
        deps,
        closures.taskRewind,
        {
          sessionId,
          projectId: identity.workingProjectId,
          projectPath: resumeProjectPath,
          live: previousProcess?.isTerminated ? undefined : previousProcess,
          settings: resumeSettings,
          task,
          message: userMessage,
        },
        serverTimestamp,
      );
    let launched: LaunchResult;
    try {
      launched = await deps.supervisor.resumeSession(
        sessionId,
        resumeProjectPath,
        userMessage,
        body.mode,
        {
          ...resumeSettings,
          admissionTier: requestAdmissionTier(c.req.raw.headers),
        },
        { requireProviderSessionId: true },
      );
    } catch (error) {
      const refusal = resumeFailureResponse(
        c,
        error,
        resumeDiagnostics,
        logContext,
      );
      if (refusal) return refusal;
      throw error;
    }

    const outcome = settleLaunch(launched, { whenQueued: "wait" });
    if (outcome.kind === "refused") return refusedLaunchResponse(c, outcome);
    void deps.userUsageService?.recordTurn(actingUsername(c), userMessage.text);
    if (outcome.kind === "queued") {
      return c.json(
        {
          ...outcome.queued,
          serverTimestamp: Date.now(),
          resume: { ...resumeDiagnostics, outcome: "queued" },
        },
        202,
      );
    }
    const result = outcome.process;
    await forgetDeletedClaudeWorktree(
      identity,
      sessionId,
      deps.sessionMetadataService,
    );

    return c.json({
      processId: result.id,
      permissionMode: result.permissionMode,
      appliedPermissionMode: result.appliedPermissionMode,
      modeVersion: result.modeVersion,
      recapAfterSeconds: result.recapAfterSeconds,
      sandboxEnforcement: result.sandboxEnforcement,
      serverTimestamp,
      resume: {
        ...resumeDiagnostics,
        outcome: "started",
        compaction:
          resumeMode === "compact-first" ? { status: "completed" } : undefined,
      },
    });
  });

  // POST /api/projects/:projectId/sessions/:sessionId/reactivate
  // Spawn or reconcile a live harness process without delivering a turn. Every
  // request is validated and serialized, including when the session is already
  // owned or another activation is still in flight.
  routes.use(
    "/projects/:projectId/sessions/:sessionId/reactivate",
    async (c, next) => {
      const projectId = c.req.param("projectId");
      if (!isUrlProjectId(projectId) || !deps.projectQueueScheduler) {
        await next();
        return;
      }

      const release = deps.projectQueueScheduler.reserveUserSessionStart(
        projectId,
        c.req.param("sessionId"),
      );
      try {
        await next();
      } finally {
        release();
      }
    },
  );
  routes.post(
    "/projects/:projectId/sessions/:sessionId/reactivate",
    async (c) => {
      const projectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");

      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }

      const parsedRequest = parseReactivateRequest(await c.req.text());
      if ("error" in parsedRequest) {
        return c.json({ error: parsedRequest.error }, 400);
      }
      const { body, helperSettings } = parsedRequest;
      const requestProject = await deps.scanner.getOrCreateProject(
        projectId,
        undefined,
        { savedSession: true },
      );
      if (!requestProject) {
        return c.json(
          { error: "Project not found or path does not exist" },
          404,
        );
      }

      const metadata = deps.sessionMetadataService?.getMetadata?.(sessionId);
      const parsedSandbox = parseSessionSandboxLevel(
        body.sandboxLevel,
        body.sandboxNetworkFirewall,
        metadata?.sandboxLevel ?? "none",
        persistedSandboxNetworkFirewall(metadata),
      );
      if ("error" in parsedSandbox) {
        return c.json({ error: parsedSandbox.error }, 400);
      }
      if (savedProviderUnsupported(deps, sessionId))
        return c.json({ error: UNSUPPORTED_PROVIDER_MESSAGE }, 409);
      const existingProcess = deps.supervisor.getProcessForSession?.(sessionId);
      const namedOrSavedProvider = Object.hasOwn(body, "provider")
        ? body.provider
        : (metadata?.provider as ProviderName | undefined);
      const identity = existingProcess
        ? null
        : await continueAfterDeletedClaudeWorktree(
            await resolveExistingSessionIdentity({
              sessionId,
              requestProjectId: projectId,
              preferredProvider: namedOrSavedProvider,
              metadata,
              folderOptional: true,
              scanner: deps.scanner,
              providerDeps: providerResolutionDeps(deps),
            }),
          );
      if (!existingProcess && !identity) {
        return c.json({ error: "Session not found" }, 404);
      }
      const providerName =
        namedOrSavedProvider ||
        (existingProcess?.provider ?? identity?.provider);
      if (!providerName) {
        return c.json({ error: "Session provider not found" }, 404);
      }
      const choices = resolveReactivationChoices(
        body,
        helperSettings,
        parsedSandbox,
        metadata,
        providerName,
      );
      const { sandboxLevel } = choices.sandbox;
      const sandboxSettingsError = getSessionSandboxSettingsError(
        sandboxLevel,
        choices.recapMode,
      );
      if (sandboxSettingsError) {
        return c.json({ error: sandboxSettingsError }, 400);
      }

      const coldSettings = coldReactivationSettings(
        choices,
        deps,
        getGlobalInstructions(),
      );
      const overrideModelSettings = namedReactivationSettings(choices);
      // A limited user reactivates only a sandboxed session, on this host,
      // inside their lock (topics/limited-users.md § Delivery v1). The cold
      // settings already carry every override the body named, so checking
      // them covers both; an override the lock then replaced follows it.
      const limitedReactivate = applyLimitedResumePolicy(c, coldSettings, body);
      if (limitedReactivate.kind === "error") {
        return c.json({ error: limitedReactivate.error }, 403);
      }
      if (limitedReactivate.kind === "applied") {
        carryLockedSettings(overrideModelSettings, coldSettings);
      }
      const requestedOverrides: SessionReactivationOverrides = {
        ...(Object.hasOwn(body, "mode") && body.mode !== undefined
          ? { permissionMode: body.mode }
          : {}),
        ...(Object.keys(overrideModelSettings).length > 0
          ? { modelSettings: overrideModelSettings }
          : {}),
      };
      const reactivationProjectPath =
        (sandboxLevel === "project-write"
          ? metadata?.sandboxProjectPath
          : undefined) ??
        existingProcess?.projectPath ??
        identity?.workingProject.path ??
        requestProject.path;
      // Waking a stopped session starts a new process, which needs its folder.
      const missingFolder = existingProcess
        ? undefined
        : await missingProjectFolder(
            sessionLaunchPlace(
              deps.sessionMetadataService,
              sessionId,
              reactivationProjectPath,
            ).folder,
          );
      if (missingFolder) return c.json(missingFolder, 409);
      const reservationProjectId = listedProjectId(
        deps.sessionMetadataService,
        existingProcess?.projectId ?? identity?.workingProjectId ?? projectId,
      );
      const release =
        reservationProjectId === projectId
          ? undefined
          : deps.projectQueueScheduler?.reserveUserSessionStart(
              reservationProjectId,
              sessionId,
            );

      let process: Process;
      try {
        process = await deps.supervisor.reactivateSession(
          reactivationProjectPath,
          sessionId,
          body.mode,
          coldSettings,
          {
            requestedOverrides,
            admissionTier: requestAdmissionTier(c.req.raw.headers),
          },
        );
      } catch (error) {
        return reactivationFailureResponse(c, error);
      } finally {
        release?.();
      }
      await forgetDeletedClaudeWorktree(
        identity,
        sessionId,
        deps.sessionMetadataService,
      );

      return c.json({
        processId: process.id,
        permissionMode: process.permissionMode,
        appliedPermissionMode: process.appliedPermissionMode,
        modeVersion: process.modeVersion,
        recapAfterSeconds: process.recapAfterSeconds,
        sandboxEnforcement: process.sandboxEnforcement,
        serverTimestamp: Date.now(),
      });
    },
  );
}
