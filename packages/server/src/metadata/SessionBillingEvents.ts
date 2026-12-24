import type { CacheMissBillingRecord } from "@yep-anywhere/shared";
import type { SqliteDatabase } from "../storage/sqlite.js";

const MAX_EVENTS_PER_SESSION = 100;

/**
 * Prompt-cache billing evidence per session (migration 048). Kept apart from
 * session metadata because it is large and only the billing page reads it.
 */
export class SessionBillingEvents {
  constructor(private readonly database: SqliteDatabase) {}

  /** Newest first. */
  recent(limit: number, includeExpectedExpiry: boolean) {
    return this.database
      .cached(
        `SELECT record FROM session_billing_events WHERE fresh = 1 OR ?
         ORDER BY timestamp DESC, id LIMIT ?`,
      )
      .all<{ record: string }>(Number(includeExpectedExpiry), limit)
      .map(({ record }) => JSON.parse(record) as CacheMissBillingRecord);
  }

  add(sessionId: string, event: CacheMissBillingRecord): void {
    this.database.transaction(() =>
      this.addWithinTransaction(sessionId, [event]),
    );
  }

  addWithinTransaction(
    sessionId: string,
    events: readonly CacheMissBillingRecord[],
  ): void {
    for (const event of events)
      this.database
        .cached(
          "INSERT INTO session_billing_events (session_id, timestamp, fresh, record) VALUES (?, ?, ?, ?)",
        )
        .run(
          sessionId,
          event.timestamp,
          Number(event.expectedInputCost.freshEnough),
          JSON.stringify(event),
        );
    this.database
      .cached(
        `DELETE FROM session_billing_events WHERE session_id = ? AND id <= (
           SELECT id FROM session_billing_events WHERE session_id = ?
           ORDER BY id DESC LIMIT 1 OFFSET ${MAX_EVENTS_PER_SESSION})`,
      )
      .run(sessionId, sessionId);
  }

  remove(sessionId: string): void {
    this.database
      .cached("DELETE FROM session_billing_events WHERE session_id = ?")
      .run(sessionId);
  }
}
