import { createHash } from "node:crypto";
import type { z } from "zod";
import { ScheduleStoreError, type ScheduleStore } from "../schedules/store.js";
import type { ScheduleRunner } from "../schedules/runner.js";
import type { Schedule, ScheduleTarget } from "../schedules/types.js";
import type { ApiLaunchContext, ApiProject, ApiProvider } from "./contracts.js";
import { CoreApiError } from "./errors.js";
import { assertPeerOperation, type ApiPrincipal } from "./peer-policy.js";
import {
  createScheduleCommandSchema,
  listScheduleRunsQuerySchema,
  listSchedulesQuerySchema,
  scheduleActionCommandSchema,
  scheduleOperations,
  updateScheduleCommandSchema,
  type ScheduleOperation,
} from "./schedule-contracts.js";

export const scheduleOperationIds: readonly string[] = scheduleOperations.map(
  (operation) => operation.id,
);
/** Retry keys are remembered for the server process, like command receipts. */
const MAX_REMEMBERED_REQUESTS = 256;

/** Per-request facts the dispatcher already resolved for the caller. */
export interface ScheduleRequestContext {
  caller: ApiPrincipal;
  launch?: ApiLaunchContext;
  scheduleId?: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  /** Whether the caller may address this project. */
  projectVisible(projectId: string): boolean;
  /** The caller's view of a session; throws its v0 lookup error. */
  session(sessionId: string): Promise<{ projectId: string }>;
  projects(
    signal?: AbortSignal,
  ): Promise<{ items: ApiProject[]; catalog?: { complete: boolean } }>;
  providers(signal?: AbortSignal): Promise<ApiProvider[]>;
}

function invalid(error: z.ZodError) {
  const issue = error.issues[0];
  const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
  return new CoreApiError(
    "invalid_request",
    `Invalid schedule request; ${path}${issue?.message ?? "inspect this operation's schema"}`,
    400,
  );
}

function translate(error: unknown): unknown {
  if (error instanceof ScheduleStoreError)
    return new CoreApiError(
      error.code,
      error.message,
      error.code === "schedule_not_found" ? 404 : 409,
    );
  if (error instanceof RangeError)
    return new CoreApiError("invalid_request", error.message, 400);
  return error;
}

/** v0 schedule operations over the durable store and its single runner. */
export class ScheduleApi {
  private readonly requests = new Map<
    string,
    { hash: string; result: Promise<unknown> }
  >();

  constructor(
    private readonly store: ScheduleStore,
    private readonly runner: Pick<ScheduleRunner, "reschedule" | "runNow">,
    /** Both agentApiManagementEnabled and agentApiSchedulingEnabled. */
    readonly enabled: () => boolean,
  ) {}

  /** Operator or granted peer with management authority, both settings on. */
  authorized(caller: ApiPrincipal, launch?: ApiLaunchContext) {
    return (
      caller.kind !== "limited" &&
      this.enabled() &&
      (!launch || Boolean(launch.management && launch.id))
    );
  }

  async handle(operation: ScheduleOperation, context: ScheduleRequestContext) {
    try {
      return await this.dispatch(operation, context);
    } catch (error) {
      throw translate(error);
    }
  }

  private assertAccess(
    operation: ScheduleOperation,
    { caller, launch }: ScheduleRequestContext,
  ) {
    if (
      caller.kind === "limited" ||
      !this.enabled() ||
      (launch && !launch.management)
    )
      throw new CoreApiError(
        "forbidden",
        "Schedules require management authority with agentApiManagementEnabled and agentApiSchedulingEnabled",
        403,
      );
    if (launch && !launch.id)
      throw new CoreApiError(
        "identity_pending",
        "Owning session is not bound yet",
        409,
      );
    assertPeerOperation(caller, operation);
  }

  private async dispatch(
    operation: ScheduleOperation,
    context: ScheduleRequestContext,
  ): Promise<unknown> {
    this.assertAccess(operation, context);
    const { caller } = context;
    switch (operation) {
      case "schedules": {
        const query = listSchedulesQuerySchema.safeParse(context.query ?? {});
        if (!query.success) throw invalid(query.error);
        const restricted = caller.kind === "peer" && !caller.allProjects;
        const page = this.store.list({
          ...(query.data.projectId !== undefined
            ? { projectId: query.data.projectId }
            : {}),
          ...(restricted ? { projectIds: caller.projects } : {}),
          state: query.data.state,
          limit: Number(query.data.limit ?? 50),
          cursor: query.data.cursor,
        });
        return page;
      }
      case "scheduleRuns": {
        const query = listScheduleRunsQuerySchema.safeParse(
          context.query ?? {},
        );
        if (!query.success) throw invalid(query.error);
        const schedule = this.visibleSchedule(context);
        return this.store.listRuns(schedule.id, {
          limit: Number(query.data.limit ?? 50),
          cursor: query.data.cursor,
        });
      }
      case "schedule":
        return this.detail(this.visibleSchedule(context));
      case "createSchedule": {
        const body = createScheduleCommandSchema.safeParse(context.body);
        if (!body.success) throw invalid(body.error);
        const { requestId, enabled, ...fields } = body.data;
        return this.once(operation, context, requestId, fields, async () => {
          const projectId = await this.targetProject(fields.target, context);
          this.assertAccess(operation, context);
          const schedule = this.store.create({
            ...fields,
            state: enabled ? "active" : "paused",
            projectId,
            createdBySessionId:
              caller.kind === "peer" ? null : (context.launch?.id ?? null),
          });
          this.runner.reschedule();
          return this.detail(schedule);
        });
      }
      case "updateSchedule": {
        const body = updateScheduleCommandSchema.safeParse(context.body);
        if (!body.success) throw invalid(body.error);
        const { requestId, ...patch } = body.data;
        return this.once(operation, context, requestId, patch, async () => {
          const current = this.visibleSchedule(context);
          const projectId = patch.target
            ? await this.targetProject(patch.target, context)
            : undefined;
          this.assertAccess(operation, context);
          const schedule = this.store.update(
            current.id,
            { ...patch, ...(projectId !== undefined ? { projectId } : {}) },
            current.revision,
          );
          this.runner.reschedule();
          return this.detail(schedule);
        });
      }
      case "pauseSchedule":
      case "resumeSchedule":
      case "deleteSchedule":
      case "runSchedule": {
        const body = scheduleActionCommandSchema.safeParse(context.body);
        if (!body.success) throw invalid(body.error);
        return this.once(operation, context, body.data.requestId, {}, () =>
          this.act(operation, this.visibleSchedule(context)),
        );
      }
    }
  }

  private async act(
    operation:
      | "pauseSchedule"
      | "resumeSchedule"
      | "deleteSchedule"
      | "runSchedule",
    current: Schedule,
  ) {
    switch (operation) {
      case "pauseSchedule": {
        const schedule = this.store.pause(current.id);
        this.runner.reschedule();
        return this.detail(schedule);
      }
      case "resumeSchedule": {
        const schedule = this.store.resume(current.id);
        this.runner.reschedule();
        return this.detail(schedule);
      }
      case "deleteSchedule":
        if (!this.store.delete(current.id))
          throw new ScheduleStoreError(
            "schedule_not_found",
            "Schedule not found",
          );
        this.runner.reschedule();
        return { id: current.id, deleted: true as const };
      case "runSchedule": {
        let run;
        try {
          run = await this.runner.runNow(current.id);
        } catch (error) {
          if (error instanceof ScheduleStoreError) throw error;
          throw new CoreApiError(
            "controller_unavailable",
            "The schedule runner is not running",
            503,
          );
        }
        return { run, schedule: this.store.get(current.id) ?? current };
      }
    }
  }

  private detail(schedule: Schedule) {
    return {
      schedule,
      lastRun: this.store.listRuns(schedule.id, { limit: 1 }).items[0] ?? null,
    };
  }

  /** A schedule outside a restricted peer's projects does not exist for it. */
  private visibleSchedule({
    scheduleId,
    projectVisible,
  }: ScheduleRequestContext) {
    const schedule = scheduleId ? this.store.get(scheduleId) : undefined;
    if (
      !schedule ||
      (schedule.projectId !== null
        ? !projectVisible(schedule.projectId)
        : false)
    )
      throw new ScheduleStoreError("schedule_not_found", "Schedule not found");
    return schedule;
  }

  /**
   * new_session targets name an existing catalog project and configured
   * provider; existing_session targets take the session's project.
   */
  private async targetProject(
    target: ScheduleTarget,
    context: ScheduleRequestContext,
  ): Promise<string> {
    if (target.kind === "existing_session")
      return (await context.session(target.sessionId)).projectId;
    if (!context.projectVisible(target.projectId))
      throw new CoreApiError("project_not_found", "Project not found", 404);
    const [projects, providers] = await Promise.all([
      context.projects(context.signal),
      context.providers(context.signal),
    ]);
    if (!projects.items.some((project) => project.id === target.projectId))
      throw new CoreApiError(
        projects.catalog?.complete === false
          ? "catalog_not_ready"
          : "project_not_found",
        "Project is not available in this server's catalog",
        projects.catalog?.complete === false ? 503 : 404,
      );
    if (!providers.some((provider) => provider.id === target.provider))
      throw new CoreApiError(
        "invalid_request",
        "Provider is not configured on this server",
        400,
      );
    context.signal?.throwIfAborted();
    return target.projectId;
  }

  /**
   * Repeating a key with the identical body returns the first outcome; a
   * different body under the same key is a conflict. Failures are forgotten,
   * since they changed nothing.
   */
  private once(
    operation: ScheduleOperation,
    { caller, launch, scheduleId }: ScheduleRequestContext,
    requestId: string,
    payload: unknown,
    execute: () => Promise<unknown>,
  ): Promise<unknown> {
    const scope =
      caller.kind === "peer"
        ? `peer:${caller.serverId}`
        : `operator:${launch?.id ?? ""}`;
    const key = JSON.stringify([scope, operation, scheduleId ?? "", requestId]);
    const hash = createHash("sha256")
      .update(JSON.stringify(payload))
      .digest("hex");
    const previous = this.requests.get(key);
    if (previous) {
      if (previous.hash !== hash)
        throw new CoreApiError(
          "request_id_conflict",
          "Idempotency-Key already names a different schedule request",
          409,
        );
      return previous.result;
    }
    const result = execute();
    this.requests.set(key, { hash, result });
    if (this.requests.size > MAX_REMEMBERED_REQUESTS)
      this.requests.delete(this.requests.keys().next().value!);
    result.catch(() => {
      if (this.requests.get(key)?.result === result) this.requests.delete(key);
    });
    return result;
  }
}
