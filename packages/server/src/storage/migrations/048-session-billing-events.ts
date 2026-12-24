/**
 * Prompt-cache billing events leave `session_metadata.extra` for a table of
 * their own. Up to 100 events, about 100 KB, sat in one session's object, so
 * every list that read its title or star read and parsed them too. The rest
 * of each object keeps its exact text. Frozen SQL.
 */
export const SESSION_BILLING_EVENTS_SCHEMA = `
CREATE TABLE session_billing_events (
 id INTEGER PRIMARY KEY,
 session_id TEXT NOT NULL,
 timestamp TEXT NOT NULL,
 fresh INTEGER NOT NULL,
 record TEXT NOT NULL
);
INSERT INTO session_billing_events (session_id, timestamp, fresh, record)
 SELECT m.session_id, COALESCE(json_extract(e.value, '$.timestamp'), ''),
  COALESCE(json_extract(e.value, '$.expectedInputCost.freshEnough'), 0), e.value
 FROM session_metadata m,
  json_each(CASE WHEN json_valid(m.extra) THEN m.extra ELSE '{}' END, '$.cacheMissBillingEvents') e
 WHERE e.type = 'object' ORDER BY m.id, e.key;
CREATE INDEX session_billing_events_session ON session_billing_events(session_id, id);
CREATE INDEX session_billing_events_time ON session_billing_events(timestamp);
DROP INDEX session_metadata_billing_events;
UPDATE session_metadata SET extra = json_remove(extra, '$.cacheMissBillingEvents')
 WHERE CASE WHEN json_valid(extra) THEN json_type(extra, '$.cacheMissBillingEvents') END IS NOT NULL;
`;
