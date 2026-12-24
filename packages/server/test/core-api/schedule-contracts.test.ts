import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  SCHEDULES_GUARDRAIL,
  createScheduleCommandSchema,
  createScheduleRequestSchema,
  emptyScheduleActionRequestSchema,
  listScheduleRunsQuerySchema,
  listSchedulesQuerySchema,
  scheduleActionCommandSchema,
  scheduleHelpSection,
  scheduleOperationDocumentation,
  scheduleOperationQueries,
  scheduleOperations,
  scheduleRecordSchema,
  scheduleRequestExamples,
  updateScheduleCommandSchema,
  updateScheduleRequestSchema,
} from "../../src/core-api/schedule-contracts.js";

const { oneShotReminder, recurringJob } = scheduleRequestExamples;
const newSession = recurringJob.target;
const existingSession = oneShotReminder.target;
const cron = (expression: string, timezone = "Europe/Berlin") => ({
  ...recurringJob,
  when: { kind: "cron", expression, timezone },
});

describe("createScheduleRequestSchema", () => {
  it.each([
    ["one-shot existing_session", oneShotReminder],
    ["recurring new_session", recurringJob],
    ["one-shot new_session", { ...oneShotReminder, target: newSession }],
    [
      "recurring existing_session",
      { ...recurringJob, target: existingSession },
    ],
    [
      "UTC instant",
      {
        ...oneShotReminder,
        when: { kind: "once", at: "2026-12-15T08:00:00Z" },
      },
    ],
    ["fastest cadence", cron("*/5 * * * *")],
    ["hour-wrapping list", cron("0,55 9 * * *")],
    ["named fields", cron("30 7 1-15 JAN-MAR MON-FRI", "UTC")],
    [
      "pool routing with launch fields",
      {
        ...recurringJob,
        target: {
          kind: "new_session",
          projectId: "p",
          provider: "codex",
          prompt: "go",
          model: "gpt-5",
          thinking: "on:high",
          routerPoolId: "pool",
          routerPolicy: "balanced",
          routerSessionSize: "small",
          routerAllowCredits: false,
          apiClient: "scheduler",
          bootInstructions: { text: "" },
        },
      },
    ],
  ])("accepts %s", (_label, body) => {
    const parsed = createScheduleRequestSchema.parse(body);
    expect(parsed.enabled).toBe(true);
  });

  it("keeps normalized labels and visibility on new-session targets", () => {
    const state = createScheduleRequestSchema.parse({
      ...recurringJob,
      target: {
        ...newSession,
        labels: [" Review ", "batched", "review"],
        inboxVisibility: "active-only",
      },
    });
    expect(state.target).toMatchObject({
      labels: ["review", "batched"],
      inboxVisibility: "active-only",
    });
  });

  it("trims name and reason and keeps prompts exact", () => {
    const parsed = createScheduleRequestSchema.parse({
      ...oneShotReminder,
      name: "  Remind  ",
      reason: " User asked ",
      enabled: false,
      target: { ...existingSession, prompt: "  exact  " },
    });
    expect(parsed).toMatchObject({
      name: "Remind",
      reason: "User asked",
      enabled: false,
      target: { prompt: "  exact  " },
    });
  });

  it.each([
    ["missing name", { ...oneShotReminder, name: undefined }],
    ["blank name", { ...oneShotReminder, name: "   " }],
    ["long name", { ...oneShotReminder, name: "x".repeat(121) }],
    ["missing reason", { ...oneShotReminder, reason: undefined }],
    ["blank reason", { ...oneShotReminder, reason: " \n " }],
    ["long reason", { ...oneShotReminder, reason: "x".repeat(501) }],
    [
      "unknown when kind",
      { ...oneShotReminder, when: { kind: "interval", every: 60 } },
    ],
    [
      "unknown target kind",
      { ...oneShotReminder, target: { kind: "shell", command: "ls" } },
    ],
    ["extra top-level key", { ...oneShotReminder, requestId: "abcdefgh" }],
    [
      "extra when key",
      { ...oneShotReminder, when: { ...oneShotReminder.when, cron: "x" } },
    ],
    [
      "extra target key",
      { ...oneShotReminder, target: { ...existingSession, delivery: "steer" } },
    ],
    [
      "attachments on new_session",
      { ...recurringJob, target: { ...newSession, attachmentIds: ["a"] } },
    ],
    [
      "offsetless at",
      { ...oneShotReminder, when: { kind: "once", at: "2026-12-15T09:00:00" } },
    ],
    [
      "date-only at",
      { ...oneShotReminder, when: { kind: "once", at: "2026-12-15" } },
    ],
    [
      "blank existing prompt",
      { ...oneShotReminder, target: { ...existingSession, prompt: "  " } },
    ],
    [
      "blank new prompt",
      { ...recurringJob, target: { ...newSession, prompt: "" } },
    ],
    [
      "direct with routerPoolId",
      { ...recurringJob, target: { ...newSession, routerPoolId: "pool" } },
    ],
    [
      "routerPolicy without pool",
      {
        ...recurringJob,
        target: { ...newSession, routing: undefined, routerPolicy: "balanced" },
      },
    ],
    [
      "connectors on codex",
      {
        ...recurringJob,
        target: {
          ...newSession,
          routing: undefined,
          routerAccountId: "a",
          routerClaudeAiConnectors: true,
        },
      },
    ],
    [
      "unknown provider",
      { ...recurringJob, target: { ...newSession, provider: "gemini" } },
    ],
    ["every minute", cron("* * * * *")],
    ["every four minutes", cron("*/4 * * * *")],
    ["close minute list", cron("0,3 * * * *")],
    ["4-minute hour wrap", cron("*/7 * * * *")],
    ["six fields", cron("0 0 9 * * *")],
    ["macro", cron("@hourly")],
    ["minute out of range", cron("60 * * * *")],
    ["named minute", cron("MON * * * *")],
    // The runtime evaluator decides, so these cannot drift from firing.
    ["start-only step", cron("5/10 * * * *")],
    ["no upcoming date", cron("0 9 31 2 *")],
    ["offset timezone", cron("0 9 * * *", "+01:00")],
    ["unknown timezone", cron("0 9 * * *", "Mars/Olympus_Mons")],
  ])("rejects %s", (_label, body) => {
    expect(createScheduleRequestSchema.safeParse(body).success).toBe(false);
  });

  it("surfaces createSession's routing refinement message", () => {
    const result = createScheduleRequestSchema.safeParse({
      ...recurringJob,
      target: { ...newSession, routerPoolId: "pool" },
    });
    expect(result.error?.issues.map((issue) => issue.message)).toContain(
      "Direct routing cannot be combined with router fields",
    );
  });

  it("requires the header-merged requestId only on the command schema", () => {
    expect(createScheduleCommandSchema.safeParse(oneShotReminder).success).toBe(
      false,
    );
    expect(
      createScheduleCommandSchema.parse({
        ...oneShotReminder,
        requestId: "retry-key-1",
      }).requestId,
    ).toBe("retry-key-1");
  });
});

describe("update and action bodies", () => {
  it("requires at least one field and validates provided ones", () => {
    expect(updateScheduleRequestSchema.safeParse({}).success).toBe(false);
    expect(
      updateScheduleCommandSchema.safeParse({ requestId: "retry-key-1" })
        .success,
    ).toBe(false);
    expect(updateScheduleRequestSchema.safeParse({ reason: "" }).success).toBe(
      false,
    );
    expect(
      updateScheduleRequestSchema.safeParse({ enabled: false }).success,
    ).toBe(false);
    expect(
      updateScheduleRequestSchema.parse({ when: recurringJob.when }),
    ).toEqual({ when: recurringJob.when });
    expect(
      updateScheduleCommandSchema.parse({
        requestId: "retry-key-1",
        name: "Renamed",
      }),
    ).toEqual({ requestId: "retry-key-1", name: "Renamed" });
  });

  it("accepts only empty action bodies", () => {
    expect(emptyScheduleActionRequestSchema.parse({})).toEqual({});
    expect(emptyScheduleActionRequestSchema.safeParse({ x: 1 }).success).toBe(
      false,
    );
    expect(
      scheduleActionCommandSchema.parse({ requestId: "retry-key-1" }),
    ).toEqual({ requestId: "retry-key-1" });
  });
});

describe("list queries", () => {
  it("bounds pagination and rejects unknown parameters", () => {
    expect(
      listSchedulesQuerySchema.parse({
        projectId: "p",
        state: "paused",
        limit: "100",
        cursor: "50",
      }),
    ).toEqual({ projectId: "p", state: "paused", limit: "100", cursor: "50" });
    for (const query of [
      { limit: "0" },
      { limit: "101" },
      { cursor: "-1" },
      { state: "deleted" },
      { sessionId: "s" },
    ])
      expect(listSchedulesQuerySchema.safeParse(query).success).toBe(false);
    expect(
      listScheduleRunsQuerySchema.safeParse({ projectId: "p" }).success,
    ).toBe(false);
  });
});

it("validates a stored schedule record", () => {
  const record = {
    id: "sch_1",
    name: recurringJob.name,
    reason: recurringJob.reason,
    state: "active",
    when: recurringJob.when,
    target: recurringJob.target,
    projectId: "<projectId>",
    nextRunAt: "2026-12-15T17:00:00.000Z",
    lastRunAt: null,
    lastRunStatus: null,
    createdBySessionId: null,
    createdAt: "2026-12-14T10:00:00.000Z",
    updatedAt: "2026-12-14T10:00:00.000Z",
    revision: 1,
  };
  expect(scheduleRecordSchema.safeParse(record).success).toBe(true);
  expect(
    scheduleRecordSchema.safeParse({ ...record, revision: 0 }).success,
  ).toBe(false);
});

describe("operation documentation", () => {
  const mutating = scheduleOperations.filter(
    (operation) => "method" in operation,
  );

  it("documents every operation and renders its OpenAPI schemas", () => {
    expect(scheduleOperations.map((operation) => operation.id)).toEqual([
      "schedules",
      "createSchedule",
      "schedule",
      "updateSchedule",
      "pauseSchedule",
      "resumeSchedule",
      "deleteSchedule",
      "runSchedule",
      "scheduleRuns",
    ]);
    expect(
      Object.keys(scheduleOperationDocumentation).sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    ).toEqual(
      scheduleOperations
        .map((operation) => operation.id)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    for (const operation of scheduleOperations) {
      const doc = scheduleOperationDocumentation[operation.id];
      expect(doc.summary.length).toBeGreaterThan(0);
      expect(doc.example.split("?")[0]).toBe(
        `/v0${operation.path.replace(/:([A-Za-z]+)/g, "{$1}")}`,
      );
      expect(() => z.toJSONSchema(operation.response)).not.toThrow();
      if ("request" in operation)
        expect(() => z.toJSONSchema(operation.request)).not.toThrow();
    }
    for (const query of Object.values(scheduleOperationQueries))
      expect(() => z.toJSONSchema(query)).not.toThrow();
  });

  it("puts the guardrail on every mutating operation and the help warning", () => {
    expect(mutating.map((operation) => operation.id)).toEqual([
      "createSchedule",
      "updateSchedule",
      "pauseSchedule",
      "resumeSchedule",
      "deleteSchedule",
      "runSchedule",
    ]);
    for (const operation of mutating)
      expect(
        scheduleOperationDocumentation[operation.id].description,
      ).toContain(SCHEDULES_GUARDRAIL);
    expect(SCHEDULES_GUARDRAIL).toMatch(
      /ONLY create, edit, pause, resume, or delete schedules/,
    );
    expect(SCHEDULES_GUARDRAIL).toMatch(
      /NEVER create schedules opportunistically/,
    );
    for (const phrase of [
      "60 seconds",
      "IANA",
      "5 minutes",
      "backfill",
      "skipped_overlap",
      "runSchedule",
    ])
      expect(
        scheduleOperationDocumentation.createSchedule.description,
      ).toContain(phrase);
  });

  it("embeds both create examples in help", () => {
    const create = scheduleOperationDocumentation.createSchedule.description;
    const help = scheduleHelpSection();
    for (const example of [oneShotReminder, recurringJob]) {
      expect(create).toContain(JSON.stringify(example));
    }
    expect(help).toContain(SCHEDULES_GUARDRAIL);
    expect(help).toContain("help?operation=createSchedule");
  });
});
