import { afterEach, expect, it } from "vitest";
import { SessionBillingEvents } from "../../src/metadata/SessionBillingEvents.js";
import {
  discoveryMigrationPrefix,
  migrateDiscoveryDatabase,
} from "../../src/storage/discovery-sqlite.js";
import {
  openSqliteOrThrow,
  type SqliteDatabase,
} from "../../src/storage/sqlite.js";
import { storedRows } from "../storage/sqlite-rows.js";

let database: SqliteDatabase | undefined;
afterEach(() => database?.close());

it("moves events to their own table and keeps the rest of each object's text", () => {
  database = openSqliteOrThrow(":memory:");
  migrateDiscoveryDatabase(database, discoveryMigrationPrefix(47));
  const event = (id: string, timestamp: string, freshEnough: boolean) => ({
    id,
    timestamp,
    expectedInputCost: { freshEnough },
    note: 'quoted "text" \\ \u2028',
  });
  const rest = '{"a":1.50,"title":"lone \\ud83d half","nested":{"b":[1,2]}}';
  const rows: Record<string, string> = {
    both: `${rest.slice(0, -1)},"cacheMissBillingEvents":${JSON.stringify([
      event("older", "2026-11-10T12:00:00Z", true),
      event("newer", "2026-11-12T12:00:00Z", false),
    ])}}`,
    untouched: rest,
    empty: '{"cacheMissBillingEvents":[]}',
    odd: "[1]",
    broken: "{not json",
  };
  const insert = database.prepare(
    "INSERT INTO session_metadata (session_id, extra) VALUES (?, ?)",
  );
  for (const [id, extra] of Object.entries(rows)) insert.run(id, extra);
  insert.finalize();

  migrateDiscoveryDatabase(database);

  expect(
    storedRows(database, "SELECT session_id, extra FROM session_metadata"),
  ).toEqual([
    { session_id: "both", extra: rest },
    { session_id: "untouched", extra: rest },
    { session_id: "empty", extra: "{}" },
    { session_id: "odd", extra: "[1]" },
    { session_id: "broken", extra: "{not json" },
  ]);
  const events = new SessionBillingEvents(database);
  expect(events.recent(10, true)).toEqual([
    event("newer", "2026-11-12T12:00:00Z", false),
    event("older", "2026-11-10T12:00:00Z", true),
  ]);
  expect(events.recent(10, false).map(({ id }) => id)).toEqual(["older"]);
});
