/** Which project a verified linked git worktree's sessions are filed under. Frozen SQL. */
export const PROJECT_WORKTREE_LINKS_SCHEMA = `
CREATE TABLE project_worktree_links (
 worktree_identity_key TEXT PRIMARY KEY, worktree_path TEXT NOT NULL,
 owner_project_id TEXT NOT NULL, owner_path TEXT NOT NULL, updated_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_project_worktree_links_owner_project_id
 ON project_worktree_links(owner_project_id);
`;
