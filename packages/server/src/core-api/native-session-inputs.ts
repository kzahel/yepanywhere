import {
  DEFAULT_PATIENT_QUEUE_PATIENCE_SECONDS,
  parseTaskBoundary,
} from "@yep-anywhere/shared";
import {
  checkTaskIdle,
  type TaskDelivery,
  TaskLaunchUncertain,
} from "../routes/task-boundary.js";
import type {
  ProviderName,
  SessionQueuedMessageSummary,
  UserMessageMetadata,
} from "@yep-anywhere/shared";
import type { UserMessage } from "../sdk/types.js";
import type { Process } from "../supervisor/Process.js";
import type { SessionProcessLookup } from "../supervisor/session-process-lookup.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import {
  compactionContinuationRefusal,
  deferSessionInput,
  prepareQueuedCompaction,
} from "../routes/session-input-admission.js";
import {
  sessionQueueSummaries,
  type SessionQueueSummaryDeps,
} from "../routes/session-queue-summaries.js";
import type {
  ApiReceipt,
  InputReceiptPatch,
  InputRequest,
} from "./command-contracts.js";
import type { ApiPendingInput } from "./input-contracts.js";
import { CoreApiError } from "./errors.js";
import type { ApiAttachment } from "./attachment-uploads.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import { MAX_CALLER_ATTACHMENT_BYTES } from "./attachment-contracts.js";
import { prepareInputAttachments } from "./input-attachments.js";

export type { InputReceiptPatch } from "./command-contracts.js";

export interface NativeSessionInputDeps extends SessionQueueSummaryDeps {
  taskDelivery?: TaskDelivery;
  globalInstructions?: () => string | undefined;
  /** The Steer now choice that the composer starts from for a provider. */
  steerNowDefault?: (provider: ProviderName) => boolean;
  supervisor: SessionProcessLookup;
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  attachmentStoragePolicy?: ProjectStoragePolicy;
}

function inputMessage(
  request: InputRequest,
  receipt: ApiReceipt,
  steerNow: boolean | undefined,
): UserMessage {
  const metadata: UserMessageMetadata = {
    deliveryIntent: request.delivery,
    // Kept on queued prompts too: a deadline or a later steer may steer them.
    ...(request.type === "prompt" && steerNow ? { steerNow } : {}),
    ...(request.delivery === "patient"
      ? { patienceSeconds: DEFAULT_PATIENT_QUEUE_PATIENCE_SECONDS }
      : {}),
    ...(request.type === "prompt" && request.steerAfterSeconds !== undefined
      ? {
          deliveryDeadlineAt: new Date(
            Date.parse(receipt.createdAt) + request.steerAfterSeconds * 1000,
          ).toISOString(),
        }
      : {}),
    apiSubmissionId: receipt.id,
    origin: "coordination",
    ...(receipt.creator.principal.kind !== "peer" && receipt.creator.sessionId
      ? { sourceSessionId: receipt.creator.sessionId }
      : {}),
    serverReceivedAt: receipt.createdAt,
  };
  return {
    text:
      request.type === "compact"
        ? `/compact${request.instructions ? ` ${request.instructions}` : ""}`
        : request.text,
    uuid: receipt.id,
    tempId: receipt.id,
    metadata,
  };
}

/**
 * Follows one input through YA's queue by its tempId. Removal is classified
 * by the queue event that removed it; anything ambiguous is reported as
 * uncertain rather than delivered.
 */
function observeQueuedInput(
  process: Process,
  tempId: string,
  type: InputRequest["type"],
  progress: (patch: InputReceiptPatch) => void,
  active: Set<() => void>,
) {
  let armed = false;
  let done = false;
  let compacting = false;
  let reported: string | undefined;
  const finish = () => {
    done = true;
    active.delete(finish);
    unsubscribe();
    unsubscribeConsumed();
    unsubscribeCancelled();
    unsubscribePushRejected();
  };
  const report = (key: string, patch: InputReceiptPatch) => {
    if (reported === key) return;
    reported = key;
    progress(patch);
  };
  const evaluate = (
    reason: "queued" | "cancelled" | "promoted" | undefined,
    eventTempId: string | undefined,
  ) => {
    if (!armed || done) return;
    // Consumed input is settled; later queue changes belong to other input.
    if (type === "prompt" && process.hasConsumedApiInput(tempId)) {
      report("released", { input: { status: "released" } });
      finish();
      return;
    }
    const entry = process
      .getDeferredQueueSummary()
      .find((item) => item.tempId === tempId);
    if (entry) {
      const state = entry.compactionGate?.state;
      if (type === "compact" && state === "compacting") {
        compacting = true;
        report("compacting", { input: { compaction: "compacting" } });
      } else if (type === "compact" && state === "failed")
        report("failed", {
          completion: "failed",
          input: { compaction: "failed" },
          failure: {
            code: "compaction_failed",
            message:
              entry.compactionGate?.reason ??
              "Provider compaction failed; later input stays held until this compaction is cancelled",
          },
        });
      else if (type === "compact" && state === "unconfirmed")
        report("unconfirmed", {
          completion: "unconfirmed",
          input: { compaction: "unconfirmed" },
        });
      return;
    }
    // A queued event never removes input; absence then is a requeue in
    // progress (an interrupt drains, then queues entries one by one).
    if (reason === "queued") return;
    // Once handed to the provider queue, later deferred-queue events belong
    // to other entries; stay subscribed for consumption or push rejection.
    if (type === "prompt" && process.hasAcceptedApiInput(tempId)) {
      report("released", { input: { status: "released" } });
      return;
    }
    if (reason === "cancelled") {
      report("cancelled", {
        delivery: "cancelled",
        input: { status: "cancelled" },
      });
    } else if (
      reason === "promoted" &&
      type === "compact" &&
      compacting &&
      eventTempId === tempId
    ) {
      // Only a confirmed compaction removes its own entry as promoted;
      // drains name the first pending entry, never a dispatched compaction.
      report("released", {
        delivery: "consumed",
        completion: "compacted",
        input: { status: "released", compaction: "compacted" },
      });
    } else if (reason === "promoted" && eventTempId === undefined) {
      // A grouped promotion or an interrupt drain that requeues: keep
      // watching. Requeued input reappears; delivered input reports
      // consumption, which marks it released.
      return;
    } else {
      // Preserved for restart, or handed to a replacement process.
      report("paused", {
        delivery: "uncertain",
        input: { status: "paused" },
        failure: {
          code: "input_paused",
          message:
            "Input left the live queue without delivery evidence, for example preserved across a restart; inspect inputs before any intentional resend",
        },
      });
    }
    finish();
  };
  const unsubscribe = process.subscribe((event) => {
    if (event.type === "deferred-queue" && !event.republished)
      evaluate(event.reason, event.tempId);
    else if (
      event.type === "terminated" ||
      event.type === "complete" ||
      (event.type === "state-change" && event.state.type === "terminated")
    ) {
      // Prompts learn owner loss from their consumption watch; a compaction
      // has none, so it reports here unless its outcome was already seen.
      if (type === "compact" && !done)
        report("ended", {
          delivery: "uncertain",
          failure: {
            code: "delivery_uncertain",
            message:
              "The provider process ended before this compaction's outcome was observed; it is not automatically retried",
          },
        });
      finish();
    }
  });
  const unsubscribeConsumed =
    type === "prompt"
      ? process.observeApiInputConsumed((id) => {
          if (!armed || done || id !== tempId) return;
          report("released", { input: { status: "released" } });
          finish();
        })
      : () => {};
  const unsubscribeCancelled =
    type === "prompt"
      ? process.observeApiInputCancelled((id) => {
          if (!armed || done || id !== tempId) return;
          finish();
        })
      : () => {};
  const unsubscribePushRejected =
    type === "prompt"
      ? process.observeApiInputPushRejected((id, error, requeued) => {
          if (!armed || done || id !== tempId) return;
          if (requeued) {
            reported = undefined;
            report("queued", { input: { status: "queued" } });
          } else {
            report("rejected", {
              delivery: "uncertain",
              failure: {
                code: "input_rejected",
                message: error,
              },
            });
            finish();
          }
        })
      : () => {};
  const observer = {
    /** Start classifying queue changes; call just before admission mutates the queue. */
    arm() {
      armed = true;
    },
    /** After admission: input not in the queue was delivered directly. */
    settle() {
      if (done) return;
      const queued = process
        .getDeferredQueueSummary()
        .some((item) => item.tempId === tempId);
      if (!queued) {
        report("released", { input: { status: "released" } });
        if (type !== "prompt" || process.hasConsumedApiInput(tempId)) finish();
      }
    },
    release: finish,
  };
  active.add(finish);
  return observer;
}

function inputStatus(
  summary: SessionQueuedMessageSummary,
): ApiPendingInput["status"] {
  const gate = summary.compactionGate?.state;
  if (gate === "compacting" || gate === "failed" || gate === "unconfirmed")
    return gate;
  return summary.status === "paused-after-restart" ? summary.status : "queued";
}

export interface InputAdmission {
  accepted: boolean;
  failure?: { code: string; message: string };
}
const revoked: InputAdmission = {
  accepted: false,
  failure: {
    code: "forbidden",
    message: "Input authority ended before queue admission; nothing was queued",
  },
};

const sessionEnded: InputAdmission = {
  accepted: false,
  failure: {
    code: "session_not_running",
    message: "The active session owner ended or changed before queue admission",
  },
};

export function nativeSessionInputs(deps: NativeSessionInputDeps) {
  const observers = new Set<() => void>();
  let preparingAttachments = 0;
  return {
    /** Command-owner shutdown releases every queue subscription. */
    close() {
      for (const release of [...observers]) release();
    },
    /** Refusals that need no receipt: provider/session cannot take this input. */
    async check(sessionId: string, request: InputRequest) {
      if (request.type === "prompt") {
        const task = parseTaskBoundary(request.text);
        if (!task) return;
        if ("error" in task)
          throw new CoreApiError("invalid_request", task.error, 400);
        const live = deps.supervisor.getProcessForSession(sessionId);
        if (live) {
          try {
            checkTaskIdle(live);
          } catch {
            throw new CoreApiError(
              "session_not_ready",
              "A new task requires an idle session with no queued input.",
              409,
            );
          }
        }
        return;
      }
      if (request.type !== "compact") return;
      const process = deps.supervisor.getProcessForSession(sessionId);
      if (!process || process.isTerminated) return;
      const probe: UserMessage = { text: "/compact", metadata: {} };
      const refusal = await prepareQueuedCompaction(process, probe, "");
      if (refusal)
        throw new CoreApiError(refusal.code, refusal.message, refusal.status);
      const continuation = compactionContinuationRefusal(
        process.provider,
        request.instructions,
        request.afterCompaction,
      );
      if (continuation)
        throw new CoreApiError(
          "compaction_continuation_unsupported",
          continuation,
          409,
        );
    },

    async admit(
      process: Process,
      request: InputRequest,
      receipt: ApiReceipt,
      progress: (patch: InputReceiptPatch) => void,
      /** Rechecked immediately before the queue mutation, after any await. */
      admissible: () => boolean = () => true,
      attachments?: readonly ApiAttachment[],
      taskStarted?: (process: Process) => void,
    ): Promise<InputAdmission> {
      const refusal = () => {
        if (!admissible()) return revoked;
        if (
          attachments &&
          (deps.supervisor.getProcessForSession(process.sessionId) !==
            process ||
            process.isTerminated)
        )
          return sessionEnded;
        return undefined;
      };
      const message = inputMessage(
        request,
        receipt,
        deps.steerNowDefault?.(process.provider),
      );
      let prepared: Awaited<ReturnType<typeof prepareInputAttachments>>;
      if (attachments) {
        if (
          attachments.reduce((sum, file) => sum + file.size, 0) >
          MAX_CALLER_ATTACHMENT_BYTES
        )
          return {
            accepted: false,
            failure: {
              code: "invalid_request",
              message: "Prompt attachments exceed 128 MiB",
            },
          };
        if (!deps.attachmentStoragePolicy || preparingAttachments >= 8)
          return {
            accepted: false,
            failure: {
              code: "command_capacity",
              message: "Attachment preparation is unavailable or busy",
            },
          };
        const refused = refusal();
        if (refused) return refused;
        preparingAttachments++;
        try {
          prepared = await prepareInputAttachments(
            attachments,
            process.projectPath,
            process.sessionId,
            deps.attachmentStoragePolicy,
            () => !refusal(),
          );
        } catch {
          return {
            accepted: false,
            failure: {
              code: "attachment_unavailable",
              message: "Could not prepare all attachments; nothing was queued",
            },
          };
        } finally {
          preparingAttachments--;
        }
        if (!prepared) return refusal() ?? sessionEnded;
        message.attachments = prepared.attachments;
      }
      const task = request.type === "prompt" && parseTaskBoundary(request.text);
      if (task) {
        try {
          if ("error" in task || !deps.taskDelivery)
            throw new Error("Task boundary unavailable");
          const refused = refusal();
          if (refused) {
            await prepared?.discard();
            return refused;
          }
          const result = await deps.taskDelivery({
            task,
            message,
            sessionId: process.sessionId,
            projectId: process.projectId,
            projectPath: process.projectPath,
            live: process,
            settings: {
              providerName: process.provider,
              globalInstructions: deps.globalInstructions?.(),
            },
            authorize: () => {
              if (!admissible())
                throw new Error("Input authority ended before delivery");
            },
            allowClear: receipt.creator.principal.kind === "superuser",
            onStarted: taskStarted,
          });
          progress({
            sessionId: result.sessionId,
            input: {
              type: request.type,
              delivery: request.delivery,
              status: "released",
            },
          });
          return { accepted: true };
        } catch (error) {
          if (error instanceof TaskLaunchUncertain) {
            if (error.sessionId) progress({ sessionId: error.sessionId });
            throw error;
          }
          await prepared?.discard();
          return {
            accepted: false,
            failure: {
              code: "input_rejected",
              message:
                error instanceof Error ? error.message : "Task boundary failed",
            },
          };
        }
      }
      let mayHaveQueued = false;
      progress({
        input: {
          type: request.type,
          delivery: request.delivery,
          status: "queued",
          ...(request.type === "compact"
            ? {
                compaction: "pending" as const,
                afterCompaction: request.afterCompaction,
              }
            : {}),
        },
      });
      const observer = observeQueuedInput(
        process,
        receipt.id,
        request.type,
        progress,
        observers,
      );
      try {
        if (request.type === "compact") {
          const continuation = compactionContinuationRefusal(
            process.provider,
            request.instructions,
            request.afterCompaction,
          );
          if (continuation) {
            observer.release();
            return {
              accepted: false,
              failure: {
                code: "compaction_continuation_unsupported",
                message: continuation,
              },
            };
          }
          const compactionRefusal = await prepareQueuedCompaction(
            process,
            message,
            request.instructions ?? "",
          );
          if (compactionRefusal) {
            observer.release();
            return { accepted: false };
          }
        }
        if (request.delivery === "steer") {
          const refused = refusal();
          if (refused) {
            observer.release();
            return refused;
          }
          observer.arm();
          process.noteInputIntent();
          // Synchronous after the authority check, and never parsed as a
          // provider command: steer delivers exact text.
          mayHaveQueued = true;
          const result = process.queueMessageInSenderOrder(message);
          if (!result.success) {
            mayHaveQueued = false;
            observer.release();
            return { accepted: false };
          }
          observer.settle();
          return { accepted: true };
        }
        process.noteInputIntent();
        let refused: InputAdmission | undefined;
        const result = await deferSessionInput(process, message, {
          beforeDefer: () => {
            refused = refusal();
            if (refused) return false;
            observer.arm();
            mayHaveQueued = true;
            return true;
          },
        });
        if (!result.success) {
          observer.release();
          mayHaveQueued = false;
          return refused ?? { accepted: false };
        }
        return { accepted: true };
      } catch (error) {
        observer.release();
        throw error;
      } finally {
        if (!mayHaveQueued) await prepared?.discard();
      }
    },

    list(
      sessionId: string,
      receiptFor: (id: string) => boolean,
      includeText: boolean,
    ): ApiPendingInput[] {
      const process = deps.supervisor.getProcessForSession(sessionId);
      return sessionQueueSummaries(deps, sessionId, process)
        .slice(0, 500)
        .map((summary) => {
          const id = summary.tempId ?? summary.id ?? "";
          const metadata = summary.metadata;
          const command = summary.kind === "ya-command";
          return {
            id,
            receiptId:
              !command && summary.tempId && receiptFor(summary.tempId)
                ? summary.tempId
                : null,
            type: command
              ? "command"
              : summary.operation === "compact"
                ? "compact"
                : "prompt",
            delivery: metadata?.deliveryIntent ?? null,
            status: inputStatus(summary),
            ...(summary.compactionGate?.reason
              ? { failure: summary.compactionGate.reason }
              : {}),
            cancellable: !command && summary.cancellable !== false && !!id,
            text: includeText ? summary.content : null,
            createdAt:
              metadata?.serverReceivedAt ??
              summary.createdAt ??
              summary.timestamp,
            ...(metadata?.deliveryDeadlineAt
              ? { deliveryDeadlineAt: metadata.deliveryDeadlineAt }
              : {}),
            creator: {
              origin: command ? "ya" : (metadata?.origin ?? "user"),
              ...(metadata?.sourceSessionId
                ? { sourceSessionId: metadata.sourceSessionId }
                : {}),
              ...(metadata?.sentByUser
                ? { sentByUser: metadata.sentByUser }
                : {}),
            },
          } satisfies ApiPendingInput;
        });
    },

    /**
     * Validates before any receipt exists and returns the cancellation to
     * run; a later loss of the input fails that receipt instead.
     */
    prepareCancel(sessionId: string, inputId: string) {
      const process = deps.supervisor.getProcessForSession(sessionId);
      const live = process && !process.isTerminated ? process : undefined;
      const entry = live
        ?.getDeferredQueueSummary()
        .find((item) => item.tempId === inputId || item.id === inputId);
      if (entry?.kind === "ya-command")
        throw new CoreApiError(
          "input_not_cancellable",
          "YA-owned queued commands are not cancelled through inputs",
          409,
        );
      if (entry && entry.cancellable === false)
        throw new CoreApiError(
          "input_not_cancellable",
          "This compaction has already been dispatched; wait for its outcome or stop the session",
          409,
        );
      const persisted = deps.sessionQueuePersistenceService
        ?.listSession(sessionId)
        .find(
          (item) =>
            item.kind === "patient" &&
            item.status === "paused-after-restart" &&
            (item.id === inputId ||
              (item.message.tempId ?? item.source?.tempId) === inputId),
        );
      const notPending = () =>
        new CoreApiError(
          "input_not_pending",
          "Input is not pending in YA's queue; it may have been delivered, consumed or cancelled already",
          409,
        );
      // Outside YA's queue only an unconsumed v0 steer can still be removed.
      const steer =
        !!live?.hasAcceptedApiInput(inputId) &&
        !live.hasConsumedApiInput(inputId);
      if (!entry && !persisted && !steer) throw notPending();
      return async () => {
        if (entry?.tempId && live) {
          if (!live.cancelDeferredMessage(entry.tempId)) throw notPending();
          await live.waitForPatientQueuePersistenceIdle();
          return { cancelled: true, inputId };
        }
        if (persisted) {
          await deps.sessionQueuePersistenceService!.deleteItem(persisted.id);
          return { cancelled: true, inputId };
        }
        if (steer && (await live?.cancelUnconfirmedSteerMessage(inputId))) {
          await live?.waitForPatientQueuePersistenceIdle();
          return { cancelled: true, inputId };
        }
        throw notPending();
      };
    },
  };
}
