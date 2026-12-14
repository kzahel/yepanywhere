// Older runs have no recorded project and remain visible to all-projects callers.
export const SCHEDULE_RUN_SCOPE_SCHEMA = `
ALTER TABLE schedule_runs ADD COLUMN project_id TEXT;
ALTER TABLE schedules ADD COLUMN last_dispatched_receipt_id TEXT;
`;
