import type { CreateSessionRequest } from "../core-api/command-contracts.js";

export type ScheduleWhen =
  | { kind: "once"; at: string }
  | { kind: "cron"; expression: string; timezone: string };

export type ScheduleTarget =
  | ({ kind: "new_session" } & Omit<
      CreateSessionRequest,
      "requestId" | "attachmentIds"
    >)
  | { kind: "existing_session"; sessionId: string; prompt: string };

export type ScheduleState = "active" | "paused" | "completed";
export type ScheduleRunTrigger = "scheduled" | "manual";
export type ScheduleRunStatus =
  | "dispatched"
  | "skipped_overlap"
  | "missed"
  | "failed";

export interface Schedule {
  id: string;
  name: string;
  reason: string;
  state: ScheduleState;
  when: ScheduleWhen;
  target: ScheduleTarget;
  projectId: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: ScheduleRunStatus | null;
  createdBySessionId: string | null;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface ScheduleRun {
  id: string;
  scheduleId: string;
  scheduleRevision: number;
  trigger: ScheduleRunTrigger;
  scheduledAt: string;
  startedAt: string;
  finishedAt: string | null;
  status: ScheduleRunStatus;
  targetSessionId: string | null;
  receiptId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export type ScheduleDispatcher = (
  schedule: Schedule,
  run: ScheduleRun,
) => Promise<{ sessionId?: string | null; receiptId?: string | null }>;
