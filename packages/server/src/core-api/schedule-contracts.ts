import { z } from "zod";
import { createSessionRequest, requestIdSchema } from "./command-contracts.js";

// This module must not import ./contracts.js: contracts.ts imports these
// schedule operations, and a cycle would leave its exports uninitialized here.

/** Minimum interval between consecutive recurring fires, in minutes. */
export const SCHEDULE_MIN_CADENCE_MINUTES = 5;
/** A one-shot later than this past its `at` is recorded missed, never run. */
export const SCHEDULE_ONCE_GRACE_SECONDS = 60;

/** Repeated verbatim in every mutating operation description and the help section. */
export const SCHEDULES_GUARDRAIL =
  "ONLY create, edit, pause, resume, or delete schedules when the user explicitly requests scheduled, future or recurring execution. NEVER create schedules opportunistically for polling, retries, waiting on tasks, or background watchdogs. Always fill reason with the user's explicit intent.";

const scheduleIdSchema = z
  .string()
  .min(1)
  .max(128)
  .describe("Schedule id from this target's schedules collection.");
const timestampSchema = z.string().describe("RFC 3339 timestamp.");

export const scheduleWhenOnceSchema = z
  .object({
    kind: z.literal("once"),
    at: z.iso
      .datetime({ offset: true })
      .describe(
        'One-shot fire time as RFC 3339 with an explicit offset or Z, for example "2026-12-15T09:00:00+01:00". If this server or machine is offline or otherwise unable to fire for more than 60 seconds past at, the run is recorded missed and is NOT run late. The schedule completes after its single run.',
      ),
  })
  .strict()
  .describe("Run once at a fixed instant: a reminder or one-time task.");

const cronField = /^[A-Za-z0-9*?,/-]+$/;

/** Values matched by one numeric cron field, or undefined when unparseable. */
function cronFieldValues(field: string, min: number, max: number) {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) return;
    const [, whole, from, to, step] = match;
    const start = whole === "*" ? min : Number(from);
    const end =
      whole === "*" ? max : to !== undefined ? Number(to) : step ? max : start;
    const stride = step === undefined ? 1 : Number(step);
    if (start < min || end > max || start > end || stride < 1) return;
    for (let value = start; value <= end; value += stride) values.add(value);
  }
  return values;
}

/** Why a 5-field expression is unacceptable, or undefined when it passes. */
function cronExpressionProblem(expression: string): string | undefined {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 || !fields.every((field) => cronField.test(field)))
    return "Use a 5-field cron expression: minute hour day-of-month month day-of-week";
  const minutes = cronFieldValues(fields[0]!, 0, 59);
  const hours = cronFieldValues(fields[1]!, 0, 23);
  if (!minutes?.size || !hours?.size)
    return "Cron minute (0-59) and hour (0-23) fields accept numbers, *, ranges, steps and lists";
  const sorted = [...minutes].sort((a, b) => a - b);
  let gap = Infinity;
  for (let index = 1; index < sorted.length; index += 1)
    gap = Math.min(gap, sorted[index]! - sorted[index - 1]!);
  // The last minute of one hour and the first of the next are adjacent fires
  // only when two consecutive hours both match.
  if ([...hours].some((hour) => hours.has((hour + 1) % 24)))
    gap = Math.min(gap, 60 - sorted.at(-1)! + sorted[0]!);
  return gap < SCHEDULE_MIN_CADENCE_MINUTES
    ? `Recurring schedules must fire at most every ${SCHEDULE_MIN_CADENCE_MINUTES} minutes`
    : undefined;
}

function isIanaTimeZone(value: string) {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(value))
    return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const scheduleWhenCronSchema = z
  .object({
    kind: z.literal("cron"),
    expression: z
      .string()
      .min(9)
      .max(256)
      .superRefine((expression, context) => {
        const problem = cronExpressionProblem(expression);
        if (problem) context.addIssue({ code: "custom", message: problem });
      })
      .describe(
        'Standard 5-field cron: minute hour day-of-month month day-of-week, for example "0 9 * * 1-5" for weekdays at 09:00. Consecutive fires must be at least 5 minutes apart; "*/5 * * * *" is the fastest accepted cadence.',
      ),
    timezone: z
      .string()
      .min(1)
      .max(64)
      .refine(isIanaTimeZone, "Use an IANA time zone such as Europe/Berlin")
      .describe(
        'IANA time zone the expression is evaluated in, for example "America/Los_Angeles", "Europe/Berlin" or "UTC". Offsets such as +01:00 are not accepted.',
      ),
  })
  .strict()
  .describe(
    "Recurring schedule. Ticks missed while the server was offline or the schedule was paused are not backfilled; the next run is the next future tick. A tick that arrives while this schedule's previous run is still in progress is recorded skipped_overlap.",
  );

export const scheduleWhenSchema = z.discriminatedUnion("kind", [
  scheduleWhenOnceSchema,
  scheduleWhenCronSchema,
]);

const schedulePromptSchema = z
  .string()
  .max(100000)
  .refine((prompt) => prompt.trim().length > 0, "Prompt must not be blank");

const sessionLaunchShape = z
  .strictObject(createSessionRequest.shape)
  .omit({ requestId: true, attachmentIds: true, prompt: true }).shape;

export const scheduleTargetNewSessionSchema = z
  .object({
    kind: z.literal("new_session"),
    ...sessionLaunchShape,
    prompt: schedulePromptSchema.describe(
      "Initial prompt for each launched session, exact text. Must not be blank; attachments are not supported.",
    ),
  })
  .strict()
  .superRefine(({ kind: _kind, ...launch }, context) => {
    // Delegate cross-field launch rules to createSession so scheduled launches
    // can never accept a combination a direct createSession would refuse.
    const result = createSessionRequest.safeParse({
      ...launch,
      requestId: "schedule-target",
    });
    if (result.success) return;
    for (const issue of result.error.issues)
      if (issue.code === "custom")
        context.addIssue({
          code: "custom",
          message: issue.message,
          path: issue.path,
        });
  })
  .describe(
    "Launch a fresh native session on every run, with the same fields and rules as createSession (except requestId and attachmentIds).",
  );

export const scheduleTargetExistingSessionSchema = z
  .object({
    kind: z.literal("existing_session"),
    sessionId: z
      .string()
      .min(1)
      .max(4096)
      .describe("Canonical YA session id from this target's sessions."),
    prompt: schedulePromptSchema.describe(
      "Exact prompt text queued on each run. Must not be blank.",
    ),
  })
  .strict()
  .describe(
    "Queue a prompt on an existing session on every run as a normal deferred input, delivered at the next turn boundary. It never steers or interrupts an active turn. A session without an active owner records a failed run; the schedule does not resume it.",
  );

export const scheduleTargetSchema = z.discriminatedUnion("kind", [
  scheduleTargetNewSessionSchema,
  scheduleTargetExistingSessionSchema,
]);

export const scheduleStateSchema = z
  .enum(["active", "paused", "completed"])
  .describe(
    "active fires on its next tick; paused never fires until resumed; completed is a one-shot that has run or was missed.",
  );
export const scheduleRunStatusSchema = z
  .enum(["dispatched", "skipped_overlap", "missed", "failed"])
  .describe(
    "dispatched: the session launch or input was admitted, not completed; follow receiptId. skipped_overlap: the previous run was still in progress. missed: the fire time passed while unable to run. failed: dispatch was refused; see errorCode.",
  );
export const scheduleRunTriggerSchema = z
  .enum(["scheduled", "manual"])
  .describe("scheduled: a due tick. manual: an explicit runSchedule call.");

const nameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .describe("Short human label shown in schedule lists.");
const reasonSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .describe(
    "The user's explicit request that authorized this schedule, in their words where possible, for example \"User asked: every weekday at 9am summarize open PRs\". Never invent a reason for an agent's own convenience.",
  );

export const scheduleRecordSchema = z.object({
  id: scheduleIdSchema,
  name: z.string(),
  reason: z.string(),
  state: scheduleStateSchema,
  when: scheduleWhenSchema,
  target: scheduleTargetSchema,
  projectId: z
    .string()
    .describe(
      "Project of the target: the new_session projectId, or the existing session's project.",
    ),
  nextRunAt: timestampSchema
    .nullable()
    .describe("Next scheduled fire; null while paused or completed."),
  lastRunAt: timestampSchema.nullable(),
  lastRunStatus: scheduleRunStatusSchema.nullable(),
  createdBySessionId: z
    .string()
    .nullable()
    .describe(
      "Trusted owning launch session that created this schedule; null for operator HTTP calls.",
    ),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  revision: z
    .number()
    .int()
    .positive()
    .describe("Increments on every update, pause or resume."),
});
export type ApiSchedule = z.infer<typeof scheduleRecordSchema>;

export const scheduleRunRecordSchema = z.object({
  id: z.string(),
  scheduleId: scheduleIdSchema,
  scheduleRevision: z
    .number()
    .int()
    .positive()
    .describe("Schedule revision whose when and target this run used."),
  trigger: scheduleRunTriggerSchema,
  scheduledAt: timestampSchema.describe(
    "Due tick time; for manual runs, when the run was requested.",
  ),
  startedAt: timestampSchema
    .nullable()
    .describe("Null when the run was skipped or missed."),
  finishedAt: timestampSchema
    .nullable()
    .describe("When dispatch finished, not when the agent's turn completed."),
  status: scheduleRunStatusSchema,
  targetSessionId: z
    .string()
    .nullable()
    .describe(
      "Launched or prompted session; read its conversation for output.",
    ),
  receiptId: z
    .string()
    .nullable()
    .describe("Command receipt for the dispatched launch or input."),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
});
export type ApiScheduleRun = z.infer<typeof scheduleRunRecordSchema>;

const createScheduleShape = {
  name: nameSchema,
  reason: reasonSchema,
  when: scheduleWhenSchema,
  target: scheduleTargetSchema,
  enabled: z
    .boolean()
    .default(true)
    .describe("false creates the schedule paused."),
};
/** Request body; the retry key arrives in the Idempotency-Key header. */
export const createScheduleRequestSchema = z
  .object(createScheduleShape)
  .strict();
/** Body after the v0 handler merges the Idempotency-Key header as requestId. */
export const createScheduleCommandSchema = z
  .object({ ...createScheduleShape, requestId: requestIdSchema })
  .strict();
export type CreateScheduleCommand = z.infer<typeof createScheduleCommandSchema>;

const updateScheduleShape = {
  name: nameSchema.optional(),
  reason: reasonSchema.optional(),
  when: scheduleWhenSchema.optional(),
  target: scheduleTargetSchema.optional(),
};
const hasUpdate = (body: Record<string, unknown>) =>
  ["name", "reason", "when", "target"].some((key) => body[key] !== undefined);
const updateRequired = "Supply at least one of name, reason, when or target";
export const updateScheduleRequestSchema = z
  .object(updateScheduleShape)
  .strict()
  .refine(hasUpdate, updateRequired);
export const updateScheduleCommandSchema = z
  .object({ ...updateScheduleShape, requestId: requestIdSchema })
  .strict()
  .refine(hasUpdate, updateRequired);
export type UpdateScheduleCommand = z.infer<typeof updateScheduleCommandSchema>;

/** pause, resume, delete and run take an empty body. */
export const emptyScheduleActionRequestSchema = z.object({}).strict();
export const scheduleActionCommandSchema = z
  .object({ requestId: requestIdSchema })
  .strict();

// Query values arrive as strings; same bounds as the shared v0 pagination.
const scheduleCursor = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,8})$/)
  .optional()
  .describe(
    "Offset returned as nextCursor by a previous page. Not a snapshot; concurrent changes can shift pages.",
  );
const scheduleLimit = z
  .string()
  .regex(/^(?:[1-9]|[1-9][0-9]|100)$/)
  .optional()
  .describe("Maximum items returned: 1–100, default 50.");
export const listSchedulesQuerySchema = z
  .object({
    projectId: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe("Exact project id; only schedules targeting it."),
    state: scheduleStateSchema.optional(),
    limit: scheduleLimit,
    cursor: scheduleCursor,
  })
  .strict();
export const listScheduleRunsQuerySchema = z
  .object({ limit: scheduleLimit, cursor: scheduleCursor })
  .strict();

const schedulePage = <Item extends z.ZodType>(item: Item) =>
  z.object({
    items: z.array(item).max(100),
    nextCursor: z
      .string()
      .nullable()
      .describe(
        "Pass as cursor for the next page; null means no more items in this observation.",
      ),
  });
export const schedulePageSchema = schedulePage(scheduleRecordSchema).describe(
  "Schedules ordered by nextRunAt, soonest first, then id.",
);
export const scheduleRunsPageSchema = schedulePage(
  scheduleRunRecordSchema,
).describe("Runs newest first.");
export const scheduleDetailResponseSchema = z.object({
  schedule: scheduleRecordSchema,
  lastRun: scheduleRunRecordSchema.nullable(),
});
export const scheduleDeleteResponseSchema = z.object({
  id: scheduleIdSchema,
  deleted: z.literal(true),
});
export const scheduleRunResponseSchema = z.object({
  run: scheduleRunRecordSchema,
  schedule: scheduleRecordSchema,
});

const oneShotReminder = {
  name: "Release notes reminder",
  reason:
    "User asked: remind me tomorrow at 9am Berlin time to draft the release notes",
  when: { kind: "once", at: "2026-12-15T09:00:00+01:00" },
  target: {
    kind: "existing_session",
    sessionId: "<sessionId>",
    prompt: "Reminder requested by the user: draft the release notes now.",
  },
} as const;
const recurringJob = {
  name: "Weekday PR summary",
  reason: "User asked: every weekday at 9am Pacific, summarize open PRs",
  when: {
    kind: "cron",
    expression: "0 9 * * 1-5",
    timezone: "America/Los_Angeles",
  },
  target: {
    kind: "new_session",
    projectId: "<projectId>",
    provider: "codex",
    prompt: "Summarize open pull requests and flag any blocked reviews.",
    routing: "direct",
  },
} as const;
/** createSchedule bodies quoted in help; tests keep them valid. */
export const scheduleRequestExamples = { oneShotReminder, recurringJob };

export const SCHEDULES_HELP_WARNING = [
  `**Agent guardrail:** ${SCHEDULES_GUARDRAIL}`,
  `One-shot (when.kind="once"): fires once at an RFC 3339 at with an explicit offset or Z. If the server or machine is unable to fire for more than ${SCHEDULE_ONCE_GRACE_SECONDS} seconds past at, the run is recorded missed and does NOT run late.`,
  `Recurring (when.kind="cron"): a 5-field expression evaluated in an IANA timezone such as America/Los_Angeles, at least ${SCHEDULE_MIN_CADENCE_MINUTES} minutes between fires. Missed ticks are never backfilled, and a tick that arrives while the previous run is still in progress is recorded skipped_overlap.`,
  "Use runSchedule to test a schedule safely once, now, without changing its state or next run.",
].join("\n\n");

/** Markdown section for the top-level /v0/help guide. */
export function scheduleHelpSection(): string {
  return [
    "## Schedules",
    "",
    SCHEDULES_HELP_WARNING,
    "",
    "One-shot reminder (POST /v0/servers/{serverId}/schedules with Idempotency-Key):",
    "",
    "```json",
    JSON.stringify(oneShotReminder, null, 2),
    "```",
    "",
    "Recurring job:",
    "",
    "```json",
    JSON.stringify(recurringJob, null, 2),
    "```",
  ].join("\n");
}

export const scheduleOperations = [
  {
    id: "schedules",
    path: "/servers/:serverId/schedules",
    response: schedulePageSchema,
  },
  {
    id: "createSchedule",
    path: "/servers/:serverId/schedules",
    method: "POST",
    request: createScheduleRequestSchema,
    response: scheduleDetailResponseSchema,
  },
  {
    id: "schedule",
    path: "/servers/:serverId/schedules/:scheduleId",
    response: scheduleDetailResponseSchema,
  },
  {
    id: "updateSchedule",
    path: "/servers/:serverId/schedules/:scheduleId/update",
    method: "POST",
    request: updateScheduleRequestSchema,
    response: scheduleDetailResponseSchema,
  },
  {
    id: "pauseSchedule",
    path: "/servers/:serverId/schedules/:scheduleId/pause",
    method: "POST",
    request: emptyScheduleActionRequestSchema,
    response: scheduleDetailResponseSchema,
  },
  {
    id: "resumeSchedule",
    path: "/servers/:serverId/schedules/:scheduleId/resume",
    method: "POST",
    request: emptyScheduleActionRequestSchema,
    response: scheduleDetailResponseSchema,
  },
  {
    id: "deleteSchedule",
    path: "/servers/:serverId/schedules/:scheduleId/delete",
    method: "POST",
    request: emptyScheduleActionRequestSchema,
    response: scheduleDeleteResponseSchema,
  },
  {
    id: "runSchedule",
    path: "/servers/:serverId/schedules/:scheduleId/run",
    method: "POST",
    request: emptyScheduleActionRequestSchema,
    response: scheduleRunResponseSchema,
  },
  {
    id: "scheduleRuns",
    path: "/servers/:serverId/schedules/:scheduleId/runs",
    response: scheduleRunsPageSchema,
  },
] as const;
export type ScheduleOperation = (typeof scheduleOperations)[number]["id"];

/**
 * Query parameters for the list operations. They are not marked paginated
 * because the shared pageQuery documents projectId as sessions-only.
 */
export const scheduleOperationQueries = {
  schedules: listSchedulesQuerySchema,
  scheduleRuns: listScheduleRunsQuerySchema,
} as const;

const mutation = (description: string) =>
  `${SCHEDULES_GUARDRAIL} Requires management authority. Supply Idempotency-Key; repeat the identical key and body after a lost response rather than generating a new key, which could duplicate the change. ${description}`;

export const scheduleOperationDocumentation: Record<
  ScheduleOperation,
  { summary: string; description: string; example: string }
> = {
  schedules: {
    summary: "List schedules",
    description:
      "List schedules soonest nextRunAt first, optionally filtered by exact projectId or state (active, paused, completed). Reading schedules never fires them. Inspect existing schedules before creating one so the user's request is not duplicated.",
    example: "/v0/servers/{serverId}/schedules?state=active&limit=50",
  },
  createSchedule: {
    summary: "Create a user-requested one-shot or recurring schedule",
    description: mutation(
      `POST strict JSON {name,reason,when,target,enabled?}. when is {kind:"once",at} for a one-shot: at is RFC 3339 with an explicit offset or Z, and a fire more than ${SCHEDULE_ONCE_GRACE_SECONDS} seconds late (server or machine offline) is recorded missed and NOT run. Or {kind:"cron",expression,timezone} for recurring work: 5 fields in an IANA timezone, at least ${SCHEDULE_MIN_CADENCE_MINUTES} minutes apart, no backfill of missed ticks, and a tick during a still-running previous run is skipped_overlap. target is {kind:"new_session",projectId,provider,prompt,...createSession launch fields} or {kind:"existing_session",sessionId,prompt}, which queues a deferred prompt and never steers or interrupts. enabled=false creates it paused. One-shot reminder: ${JSON.stringify(oneShotReminder)}. Recurring job: ${JSON.stringify(recurringJob)}. Use runSchedule to test it once now.`,
    ),
    example: "/v0/servers/{serverId}/schedules",
  },
  schedule: {
    summary: "Inspect one schedule",
    description:
      "Read the schedule record, including state, nextRunAt and revision, with its most recent run or null. A dispatched run means the launch or input was admitted; read the target session's conversation for the outcome.",
    example: "/v0/servers/{serverId}/schedules/{scheduleId}",
  },
  updateSchedule: {
    summary: "Edit a schedule at the user's request",
    description: mutation(
      "POST strict JSON with at least one of {name,reason,when,target}; each replaces the stored value whole. A changed when recomputes nextRunAt from now without backfill. The revision increments and later runs record it.",
    ),
    example: "/v0/servers/{serverId}/schedules/{scheduleId}/update",
  },
  pauseSchedule: {
    summary: "Pause a schedule at the user's request",
    description: mutation(
      "POST {}. A paused schedule never fires and nextRunAt becomes null. Pausing does not cancel a run that was already dispatched.",
    ),
    example: "/v0/servers/{serverId}/schedules/{scheduleId}/pause",
  },
  resumeSchedule: {
    summary: "Resume a paused schedule at the user's request",
    description: mutation(
      `POST {}. Computes the next run from now; ticks missed while paused are not backfilled. A one-shot more than ${SCHEDULE_ONCE_GRACE_SECONDS} seconds past its at is recorded missed rather than run.`,
    ),
    example: "/v0/servers/{serverId}/schedules/{scheduleId}/resume",
  },
  deleteSchedule: {
    summary: "Delete a schedule at the user's request",
    description: mutation(
      "POST {}. Permanently removes the schedule so it never fires again. Sessions and receipts from earlier runs are unaffected.",
    ),
    example: "/v0/servers/{serverId}/schedules/{scheduleId}/delete",
  },
  runSchedule: {
    summary: "Run a schedule once now to test it",
    description: mutation(
      "POST {}. Dispatches the target once immediately with trigger=manual: the safe way to check a schedule does what the user asked. It does not change state or nextRunAt, and the overlap rule still applies. Returns the run and the schedule; follow run.receiptId and read the target session's conversation for the outcome.",
    ),
    example: "/v0/servers/{serverId}/schedules/{scheduleId}/run",
  },
  scheduleRuns: {
    summary: "List a schedule's run history",
    description:
      "List runs newest first with trigger, status (dispatched, skipped_overlap, missed or failed), targetSessionId, receiptId and any error. dispatched is admission, not turn completion.",
    example: "/v0/servers/{serverId}/schedules/{scheduleId}/runs?limit=50",
  },
};
