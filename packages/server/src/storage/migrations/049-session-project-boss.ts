/**
 * Boss sessions and the sessions under them, or owing one a message, are read
 * on every roster request; the index holds only those rows. Frozen SQL.
 */
export const SESSION_PROJECT_BOSS_SCHEMA = `
CREATE INDEX session_metadata_project_boss ON session_metadata(session_id)
 WHERE CASE WHEN json_valid(extra) THEN json_type(extra, '$.projectBoss') END = 'object';
`;
