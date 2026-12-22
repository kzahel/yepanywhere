/**
 * Which sessions' creator facts changed, in order, for the retained query's
 * creator index. One row per created session, whichever connection wrote the
 * fact. Facts from before this migration are not copied here: a reader without
 * a saved position reads the edges themselves first, through an index holding
 * only active creation edges. Frozen SQL.
 */
export const SESSION_CREATOR_CHANGES_SCHEMA = `
CREATE TABLE session_creator_changes (target TEXT PRIMARY KEY, revision INTEGER NOT NULL);
CREATE INDEX session_creator_change_order ON session_creator_changes(revision);
CREATE INDEX session_relationship_created ON session_relationship_edges(target)
 WHERE active=1 AND type='created_session';
CREATE TRIGGER session_creator_evidence_insert AFTER INSERT ON session_relationship_evidence BEGIN
 INSERT INTO session_creator_changes
  SELECT target,(SELECT COALESCE(MAX(revision),0)+1 FROM session_creator_changes)
  FROM session_relationship_edges WHERE id=NEW.edge_id AND type='created_session'
  ON CONFLICT(target) DO UPDATE SET revision=excluded.revision;
END;
CREATE TRIGGER session_creator_evidence_update AFTER UPDATE OF state,trust ON session_relationship_evidence
WHEN OLD.state<>NEW.state OR OLD.trust<>NEW.trust BEGIN
 INSERT INTO session_creator_changes
  SELECT target,(SELECT COALESCE(MAX(revision),0)+1 FROM session_creator_changes)
  FROM session_relationship_edges WHERE id=NEW.edge_id AND type='created_session'
  ON CONFLICT(target) DO UPDATE SET revision=excluded.revision;
END;
CREATE TRIGGER session_creator_evidence_delete AFTER DELETE ON session_relationship_evidence BEGIN
 INSERT INTO session_creator_changes
  SELECT target,(SELECT COALESCE(MAX(revision),0)+1 FROM session_creator_changes)
  FROM session_relationship_edges WHERE id=OLD.edge_id AND type='created_session'
  ON CONFLICT(target) DO UPDATE SET revision=excluded.revision;
END;
CREATE TABLE collection_cache_creators (id TEXT PRIMARY KEY, creator TEXT NOT NULL);
UPDATE collection_checkpoint SET valid=0 WHERE id=1;
`;
