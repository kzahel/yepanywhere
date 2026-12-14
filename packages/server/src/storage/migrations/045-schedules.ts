/** Frozen SQL for schedule definitions and their run history. */
export const SCHEDULES_SCHEMA = `
CREATE TABLE schedules (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'completed')),
  when_kind TEXT NOT NULL CHECK (when_kind IN ('once', 'cron')),
  when_json TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('new_session', 'existing_session')),
  target_json TEXT NOT NULL,
  project_id TEXT,
  next_run_at TEXT,
  last_run_at TEXT,
  last_run_status TEXT CHECK (last_run_status IN ('dispatched', 'skipped_overlap', 'missed', 'failed')),
  last_run_id TEXT,
  last_dispatched_session_id TEXT,
  created_by_session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  CHECK ((state = 'active') = (next_run_at IS NOT NULL))
);

CREATE INDEX idx_schedules_active_due ON schedules (next_run_at, id) WHERE state = 'active';
CREATE INDEX idx_schedules_created ON schedules (created_at DESC, id DESC);

CREATE TABLE schedule_runs (
  id TEXT PRIMARY KEY NOT NULL,
  schedule_id TEXT NOT NULL REFERENCES schedules (id) ON DELETE CASCADE,
  schedule_revision INTEGER NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
  scheduled_at TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('dispatched', 'skipped_overlap', 'missed', 'failed')),
  target_session_id TEXT,
  receipt_id TEXT,
  error_code TEXT,
  error_message TEXT
);

CREATE INDEX idx_schedule_runs_started ON schedule_runs (schedule_id, started_at DESC, id DESC);
`;
