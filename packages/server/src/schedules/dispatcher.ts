import { SUPERUSER } from "../auth/principal.js";
import type { ApiReceipt } from "../core-api/command-contracts.js";
import { CoreApiError } from "../core-api/errors.js";
import type { ApiReceiptStore } from "../core-api/receipt-store.js";
import type { CoreApi } from "../core-api/service.js";
import type { ScheduleDispatcher } from "./types.js";

/** apiClient recorded on sessions a schedule launches without naming one. */
const SCHEDULE_API_CLIENT = "schedule";
/** Bounded wait for a launch receipt to name its session before the run settles. */
const SESSION_WAIT_MS = 10_000;

export interface ScheduleDispatchDeps {
  core: Pick<CoreApi, "call">;
  receipts?: Pick<ApiReceiptStore, "get" | "launchingSession">;
  /** Bounded receipt observation; the receipt store owns its timer. */
  followReceipt?(
    receiptId: string,
    after: string | undefined,
    signal: AbortSignal,
  ): Promise<{ cursor: string; receipt: ApiReceipt | null }>;
  /** Whether a live native owner is still working in this session. */
  sessionBusy?(sessionId: string): boolean;
  /** Effective scheduling authorization at fire time. */
  enabled(): boolean;
}

/** Retry identity shared by every attempt to dispatch one run. */
const scheduleRunRequestId = (runId: string) => `schedule-run-${runId}`;

/** A refused receipt; the run records its failure code and message. */
class ScheduleDispatchRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function assertAdmitted(receipt: ApiReceipt) {
  if (receipt.state === "failed")
    throw new ScheduleDispatchRefused(
      receipt.failure?.code ?? "dispatch_refused",
      receipt.failure?.message ?? "The scheduled command was refused",
    );
}

/**
 * Dispatches through the same v0 command paths a caller would use, as the
 * local operator: new_session through createSession and existing_session
 * through createInput with deferred delivery.
 */
export function createScheduleDispatcher(deps: ScheduleDispatchDeps) {
  const closing = new AbortController();

  async function awaitSession(receipt: ApiReceipt): Promise<ApiReceipt> {
    if (!deps.followReceipt) return receipt;
    const deadline = AbortSignal.any([
      closing.signal,
      AbortSignal.timeout(SESSION_WAIT_MS),
    ]);
    let current = receipt;
    let cursor: string | undefined;
    while (
      !current.sessionId &&
      current.state === "dispatching" &&
      !deadline.aborted
    ) {
      try {
        const followed = await deps.followReceipt(receipt.id, cursor, deadline);
        cursor = followed.cursor;
        if (followed.receipt) current = followed.receipt;
      } catch {
        break;
      }
    }
    return current;
  }

  const dispatch: ScheduleDispatcher = async (schedule, run) => {
    const authorizeCommand = (projectId: string) => {
      if (closing.signal.aborted)
        throw new CoreApiError(
          "controller_unavailable",
          "Schedule runtime is closing",
          503,
        );
      if (schedule.projectId === null || projectId !== schedule.projectId)
        throw new CoreApiError(
          "forbidden",
          "The schedule target is outside its recorded project",
          403,
        );
      if (!deps.enabled())
        throw new CoreApiError(
          "forbidden",
          "Scheduling is disabled: agentApiManagementEnabled and agentApiSchedulingEnabled are both required",
          403,
        );
    };
    authorizeCommand(schedule.projectId ?? "");
    const requestId = scheduleRunRequestId(run.id);
    const target = schedule.target;
    if (target.kind === "existing_session") {
      const receipt = (await deps.core.call("createInput", SUPERUSER, {
        serverId: "self",
        signal: closing.signal,
        authorizeCommand,
        sessionId: target.sessionId,
        body: {
          type: "prompt",
          text: target.prompt,
          delivery: "deferred",
          requestId,
        },
      })) as ApiReceipt;
      assertAdmitted(receipt);
      return {
        sessionId: receipt.sessionId ?? target.sessionId,
        receiptId: receipt.id,
      };
    }
    const { kind: _kind, ...launch } = target;
    const admitted = (await deps.core.call("createSession", SUPERUSER, {
      serverId: "self",
      signal: closing.signal,
      authorizeCommand,
      body: {
        ...launch,
        apiClient: launch.apiClient ?? SCHEDULE_API_CLIENT,
        requestId,
      },
    })) as ApiReceipt;
    const receipt = await awaitSession(admitted);
    assertAdmitted(receipt);
    return { sessionId: receipt.sessionId, receiptId: receipt.id };
  };

  /** A run is still in progress while its launch is pending or its owner works. */
  const isRunActive = (previous: {
    sessionId: string | null;
    receiptId: string | null;
  }) => {
    const receipt = previous.receiptId
      ? deps.receipts?.get(previous.receiptId)
      : undefined;
    if (
      receipt?.state === "dispatching" ||
      receipt?.state === "queued" ||
      (receipt?.state === "accepted" && receipt.input?.status === "queued")
    )
      return true;
    const sessionId = receipt?.sessionId ?? previous.sessionId;
    return (
      sessionId !== null &&
      (Boolean(deps.receipts?.launchingSession(sessionId)) ||
        Boolean(deps.sessionBusy?.(sessionId)))
    );
  };

  return {
    dispatch,
    isRunActive,
    close() {
      closing.abort();
    },
  };
}
