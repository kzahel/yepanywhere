import assert from "node:assert/strict";
import { DatabaseSync, StatementSync } from "node:sqlite";
import test from "node:test";
import { countSql } from "./layer2-sql-counts.mjs";

const ROWS = 500;
let counts = {};
countSql({ DatabaseSync, StatementSync }, (metric, amount = 1) => {
  counts[metric] = (counts[metric] ?? 0) + amount;
});

const database = new DatabaseSync(":memory:");
database.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, provider TEXT, updated INTEGER, starred INTEGER);
  CREATE INDEX sessions_updated ON sessions(updated DESC);
  CREATE INDEX sessions_starred ON sessions(id) WHERE starred = 1;
  CREATE TABLE edges(parent TEXT, child TEXT);`);
const insert = database.prepare("INSERT INTO sessions VALUES (?, ?, ?, 0)");
for (let index = 0; index < ROWS; index += 1)
  insert.run(`s${index}`, index % 2 ? "pi" : "grok", index);

const cost = (sql, ...params) => {
  counts = {};
  const rows = database.prepare(sql).all(...params);
  return { returned: rows.length, scanned: counts.sqlRowsScanned ?? 0 };
};

test("a lookup that walks its table costs the table, whatever it returns", () => {
  const indexed = cost("SELECT * FROM sessions WHERE id = ?", "s7");
  assert.deepEqual(indexed, { returned: 1, scanned: 0 });
  // The same answer once the index cannot be used.
  const walked = cost("SELECT * FROM sessions WHERE +id = ?", "s7");
  assert.deepEqual(walked, { returned: 1, scanned: ROWS });
  assert.equal(counts["scan.sessions"], 1);
  assert.equal(counts.sqlRowsRead, 1);
  assert.equal(
    cost("SELECT s.id FROM sessions AS s WHERE s.provider = 'x' LIMIT 1")
      .scanned,
    ROWS,
    "an alias, a filter and a limit hide nothing",
  );
  assert.equal(cost("SELECT count(*) FROM sessions").scanned, ROWS);
  assert.equal(
    cost("SELECT * FROM sessions ORDER BY provider LIMIT 3").scanned,
    ROWS,
    "sorting visits every row before the limit",
  );
});

test("a limit hides none of the rows an answer was made from", () => {
  // One row in the last place, found through a view whose filter is its own.
  database.exec(`UPDATE sessions SET starred = 2 WHERE id = 's0';
    CREATE VIEW filtered AS SELECT * FROM sessions WHERE starred = 2;
    CREATE VIEW renamed AS SELECT s.id FROM sessions AS s WHERE s.starred = 2;`);
  for (const sql of [
    "SELECT count(*) FROM sessions LIMIT 1",
    "SELECT sum(updated) AS total FROM sessions LIMIT 1",
    "SELECT avg(updated) FROM sessions LIMIT 1",
    "SELECT max(starred) FROM sessions LIMIT 1",
    "SELECT group_concat(id) FROM sessions LIMIT 1",
    "SELECT id, row_number() OVER () FROM sessions LIMIT 1",
    "SELECT provider FROM sessions GROUP BY provider LIMIT 1",
    "SELECT DISTINCT provider FROM sessions LIMIT 1",
    "SELECT id FROM sessions LIMIT 1",
    "SELECT id FROM filtered LIMIT 1",
    "SELECT id FROM renamed LIMIT 1",
    "SELECT max(updated) FROM filtered LIMIT 1",
    `SELECT id FROM sessions LIMIT 1 OFFSET ${ROWS - 1}`,
    `SELECT id FROM sessions ORDER BY updated DESC LIMIT 1 OFFSET ${ROWS - 1}`,
    `SELECT id FROM sessions LIMIT ${ROWS - 1}, 1`,
    "SELECT * FROM (SELECT count(*) FROM sessions) LIMIT 1",
  ])
    assert.deepEqual(cost(sql), { returned: 1, scanned: ROWS }, sql);
  counts = {};
  database.prepare("SELECT id FROM sessions LIMIT 1 OFFSET ?").get(ROWS - 1);
  assert.equal(counts.sqlRowsScanned, ROWS, "read by get()");
});

test("the largest value costs the table unless it is looked up", () => {
  database.exec(`CREATE TABLE changes(revision INTEGER PRIMARY KEY, size INTEGER, "rowid" INTEGER);
    INSERT INTO changes(size, "rowid") SELECT updated, updated FROM sessions;`);
  for (const [sql, scanned] of [
    // An ordinary column may be called that.
    ["SELECT max(rowid) FROM changes LIMIT 1", ROWS],
    // These read one row, but no plan tells them from the ones that do not.
    ["SELECT coalesce(max(revision), 0) FROM changes", ROWS],
    ["SELECT max(updated) FROM sessions", ROWS],
    ["SELECT max(size) FROM changes", ROWS],
    ["SELECT max(c.size) FROM changes AS c LIMIT 1", ROWS],
    ["SELECT max(revision) FROM changes WHERE size < 0", ROWS],
    ["SELECT max(size) FROM changes WHERE revision = 7", 0],
    ["SELECT size FROM changes WHERE revision = 7", 0],
  ])
    assert.deepEqual(cost(sql), { returned: 1, scanned }, sql);
});

test("a plan is read again once an index comes or goes", () => {
  const byProvider = "SELECT id FROM sessions WHERE provider = ?";
  assert.equal(cost(byProvider, "x").scanned, ROWS);
  database.exec("CREATE INDEX sessions_provider ON sessions(provider)");
  assert.equal(cost(byProvider, "x").scanned, 0);
  database.exec("DROP INDEX sessions_provider");
  assert.equal(cost(byProvider, "x").scanned, ROWS);
});

test("reads that walk no table are not charged for one", () => {
  assert.equal(cost("SELECT id FROM sessions WHERE starred = 1").scanned, 0);
  assert.equal(
    cost("SELECT value FROM json_each(?)", JSON.stringify([1, 2])).scanned,
    0,
  );
  assert.equal(cost("SELECT 1").scanned, 0);
  const never = "SELECT id FROM sessions WHERE provider = 'pi' AND 0 LIMIT 9";
  assert.equal(cost(never).scanned, 0);
  assert.equal(
    cost(
      "SELECT id FROM sessions UNION ALL SELECT id FROM sessions WHERE +id = 'x' AND 0",
    ).scanned,
    2 * ROWS,
    "only its own part never starts",
  );
  assert.equal(
    cost("WITH picked AS MATERIALIZED (SELECT 's7' AS id) SELECT * FROM picked")
      .scanned,
    0,
  );
});

test("an index built for one query is a walk of its table", () => {
  database.exec("INSERT INTO edges SELECT id, id FROM sessions");
  const { scanned } = cost(
    "SELECT count(*) FROM edges a JOIN edges b ON a.parent = b.child",
  );
  assert.equal(scanned, 2 * ROWS);
});
