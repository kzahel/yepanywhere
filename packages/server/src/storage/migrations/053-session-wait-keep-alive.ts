/** Frozen SQL letting a pending wait keep its session's idle provider process. */
export const SESSION_WAIT_KEEP_ALIVE_SCHEMA = `
ALTER TABLE session_waits ADD COLUMN keep_alive INTEGER NOT NULL DEFAULT 0 CHECK (keep_alive IN (0, 1));
`;
