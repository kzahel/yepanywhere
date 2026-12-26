import { parseTaskBoundary, type ProviderName } from "@yep-anywhere/shared";
import { submitWebTask, type TaskRewind } from "./task-boundary.js";
import type { Hono } from "hono";
import type { SessionMetadataService } from "../metadata/index.js";
import {
  type StartSessionBody,
  hasSessionMessageContent,
  permissionModeError,
  namesRouterSelection,
} from "./session-launch-request.js";
import { retiredExecutorError } from "../sessions/session-launch-settings.js";
import { parseSlashCommandSubmission } from "../sdk/slashCommandEmulation.js";
import {
  deferSessionInput,
  prepareQueuedCompaction,
} from "./session-input-admission.js";
import { dispatchProviderCommand } from "../supervisor/provider-command.js";
import type { UserMessage } from "../sdk/types.js";
import { getProvider } from "../sdk/providers/index.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import {
  buildUserMessageMetadata,
  normalizeOptionalServiceTier,
} from "./session-request-helpers.js";
import {
  resolveCompactModelSettings,
  type CompactModelSettingsDeps,
} from "../sessions/session-compact-thresholds.js";
import { isClaudeSdkProviderName } from "./session-provider-resolution.js";
import {
  sessionQueueSummaries,
  type SessionQueueSummaryDeps,
} from "./session-queue-summaries.js";
import { buildThinkingOptions } from "./session-thinking-options.js";
import { actingUsername } from "../auth/limitedLaunchPolicy.js";
import type { UserUsageService } from "../auth/UserUsageService.js";

/** What the message route reads from the sessions route deps. */
export interface SessionMessageRouteDeps
  extends CompactModelSettingsDeps,
    SessionQueueSummaryDeps {
  supervisor: Supervisor;
  sessionMetadataService?: SessionMetadataService;
  userUsageService?: UserUsageService;
}

/** The sessions route factory's closures the message route calls. */
export interface SessionMessageRouteClosures {
  taskRewind: TaskRewind;
  getGlobalInstructions: () => string | undefined;
}

/** Why a live session refuses the settings a message asks for, if it does. */
function messageSettingsError(body: StartSessionBody): string | undefined {
  if (namesRouterSelection(body)) {
    return "Router account selection is only supported when creating a session; resumed sessions retain their pin";
  }
  return permissionModeError(body.mode);
}

/**
 * `POST /sessions/:sessionId/messages`, which delivers, steers or defers one
 * message to a live session. Registered at the route's old position in the
 * sessions route factory so route order is unchanged.
 */
export function registerSessionMessageRoute(
  routes: Hono,
  deps: SessionMessageRouteDeps,
  closures: SessionMessageRouteClosures,
): void {
  const { getGlobalInstructions } = closures;

  // POST /api/sessions/:sessionId/messages - Queue message
  routes.post("/sessions/:sessionId/messages", async (c) => {
    const sessionId = c.req.param("sessionId");

    const process = deps.supervisor.getProcessForSession(sessionId);
    if (!process) {
      return c.json({ error: "No active process for session" }, 404);
    }

    let body: StartSessionBody & { deferred?: boolean };
    try {
      body = await c.req.json<StartSessionBody & { deferred?: boolean }>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const settingsError = messageSettingsError(body);
    if (settingsError) {
      return c.json({ error: settingsError }, 400);
    }

    if (!hasSessionMessageContent(body)) {
      return c.json({ error: "Message is required" }, 400);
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
        body.deferred ? "deferred" : "direct",
        actingUsername(c),
      ),
    };

    if (
      userMessage.metadata?.turnEffort &&
      process.provider !== "codex" &&
      !isClaudeSdkProviderName(process.provider)
    ) {
      return c.json(
        { error: "This provider does not support one-turn effort modifiers" },
        400,
      );
    }

    // Check if process is terminated
    if (process.isTerminated) {
      return c.json(
        {
          error: "Process terminated",
          reason: process.terminationReason,
        },
        410,
      ); // 410 Gone
    }

    const task = parseTaskBoundary(body.message ?? "");
    if (task)
      return submitWebTask(
        c,
        deps,
        closures.taskRewind,
        {
          sessionId,
          projectId: process.projectId,
          projectPath: process.projectPath,
          live: process,
          settings: {
            providerName: process.provider,
            globalInstructions: getGlobalInstructions(),
          },
          task,
          message: userMessage,
        },
        serverTimestamp,
      );

    // Invalidate speculative idle work before any provider-native command or
    // delivery preparation can await.
    process.noteInputIntent();

    // Past the request-shape guards this turn is delivered or queued, so it
    // counts here rather than at each of the branches below.
    void deps.userUsageService?.recordTurn(actingUsername(c), userMessage.text);

    // Provider-native slash commands (e.g. Codex `/compact`) are dispatched
    // through the provider's own protocol rather than delivered as turn text the
    // model would never interpret. Claude's `/compact` reports handled:false and
    // falls through to normal delivery so the SDK handles it as a regular turn
    // (and any trailing focus instructions reach the SDK verbatim). Native
    // controls stay out-of-band except explicitly queued compaction, which
    // must retain its selected delivery boundary.
    const parsed = parseSlashCommandSubmission(body.message);
    if (parsed?.name === "compact" && body.deferred) {
      const refusal = await prepareQueuedCompaction(
        process,
        userMessage,
        parsed.argument,
      );
      if (refusal) return c.json({ error: refusal.message }, refusal.status);
    }
    if (parsed && !userMessage.queuedCompact) {
      const providerResult = await dispatchProviderCommand(
        process,
        parsed,
        body.tempId,
        deps.sessionMetadataService,
      );
      if (providerResult.handled) {
        if (providerResult.error) {
          return c.json(
            { error: providerResult.error, reason: providerResult.error },
            409,
          );
        }
        return c.json({ queued: true, serverTimestamp });
      }
    }

    // Uploads arriving outside the composer follow this choice in "auto".
    process.noteBusySendAction(userMessage);

    // Retained for response compatibility. YA no longer chooses an implicit
    // model-specific threshold; only an explicit per-model setting can trigger
    // early compaction.
    const compactQueued = false;

    // Deferred messages stay server-side until Process reaches a safe delivery
    // boundary. If the process is already idle, Process can accept them now.
    if (
      body.deferred ||
      process.queuedCompactionBlocksInput ||
      (userMessage.metadata?.turnEffort && process.state.type !== "idle")
    ) {
      const deferredResult = await deferSessionInput(process, userMessage, {
        mode: body.mode,
      });
      if (!deferredResult.success) {
        return c.json(
          {
            error: "Failed to queue message",
            reason: deferredResult.error,
          },
          410,
        );
      }
      return c.json({
        queued: true,
        deferred: deferredResult.deferred,
        promoted: deferredResult.promoted,
        position: deferredResult.position,
        deferredMessages: sessionQueueSummaries(deps, sessionId, process),
        serverTimestamp,
      });
    }

    const { thinking, effort } = buildThinkingOptions(body);

    const metadataProvider = deps.sessionMetadataService?.getProvider(
      sessionId,
    ) as ProviderName | undefined;
    const executorError =
      retiredExecutorError(
        deps.sessionMetadataService?.getExecutor(sessionId),
      ) || retiredExecutorError(body.executor);
    if (executorError) {
      return c.json({ error: executorError }, 400);
    }

    const model =
      body.model && body.model !== "default"
        ? body.model
        : (process.resolvedModel ?? process.model);
    const serviceTier = normalizeOptionalServiceTier(body.serviceTier);
    const requestedProvider =
      metadataProvider ?? body.provider ?? process.provider;

    // Per-model preemptive-compaction threshold (task 029). The route holds the
    // settings; the Supervisor stays settings-agnostic. Key strictly by the YA
    // model id: the alias the user picked this turn, else the live requested
    // alias, else the alias persisted at launch (survives restart), else the
    // provider's reported→YA-id helper for sessions YA didn't start. No family
    // fallback. See topics/provider-abstraction.md § Per-model settings keying.
    const yaModelId =
      body.model ??
      process.requestedModel ??
      deps.sessionMetadataService?.getRequestedModel(sessionId) ??
      getProvider(requestedProvider)?.yaModelIdForReported?.(
        process.resolvedModel,
      );
    const compactSettings = resolveCompactModelSettings(deps, {
      provider: requestedProvider,
      yaModelId,
    });

    // Use queueMessageToSession which handles thinking mode changes
    // If thinking mode changed, it will restart the process automatically
    const queueGlobalInstructions = getGlobalInstructions();
    const result = await deps.supervisor.queueMessageToSession(
      sessionId,
      process.projectPath,
      userMessage,
      body.mode,
      {
        model,
        serviceTier,
        thinking,
        effort,
        providerName: requestedProvider,
        globalInstructions: queueGlobalInstructions,
        permissions: body.permissions,
        ...compactSettings,
      },
    );

    if (!result.success) {
      return c.json(
        {
          error: "Failed to queue message",
          reason: result.error,
        },
        410,
      ); // 410 Gone - process is no longer available
    }

    return c.json({
      queued: true,
      compactQueued,
      restarted: result.restarted,
      processId: result.process?.id,
      serverTimestamp,
    });
  });
}
