/** Indexed resolved-path lookup key for projects whose stored path is a link. Frozen SQL. */
export const PROJECT_RESOLVED_PATH_SCHEMA = `
ALTER TABLE project_discovery_facts ADD COLUMN resolved_identity_key TEXT;
CREATE INDEX idx_project_discovery_facts_resolved_identity_key
 ON project_discovery_facts(resolved_identity_key)
 WHERE resolved_identity_key IS NOT NULL;
`;
