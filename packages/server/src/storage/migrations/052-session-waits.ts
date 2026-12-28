/** Frozen SQL for API-registered waits on work outside a session's provider process. */
export const SESSION_WAITS_SCHEMA = `
CREATE TABLE session_waits (
  session_id TEXT NOT NULL,
  wait_id TEXT NOT NULL,
  source TEXT NOT NULL,
  label TEXT NOT NULL,
  summary TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'cancelled', 'expired', 'orphaned')),
  outcome TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT,
  expected_at TEXT,
  expires_at TEXT NOT NULL,
  resolved_by_input_id TEXT,
  resources_json TEXT,
  liveness_json TEXT,
  inspect_json TEXT,
  PRIMARY KEY (session_id, wait_id),
  CHECK ((status = 'pending') = (resolved_at IS NULL))
) WITHOUT ROWID;

CREATE INDEX idx_session_waits_due ON session_waits (expires_at) WHERE status = 'pending';
CREATE INDEX idx_session_waits_pending ON session_waits (session_id) WHERE status = 'pending';
`;
