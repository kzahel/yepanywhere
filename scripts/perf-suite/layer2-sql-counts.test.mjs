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

test("a plan is read again once an index comes or goes", () => {
  const byProvider = "SELECT id FROM sessions WHERE provider = ?";
  assert.equal(cost(byProvider, "x").scanned, ROWS);
  database.exec("CREATE INDEX sessions_provider ON sessions(provider)");
  assert.equal(cost(byProvider, "x").scanned, 0);
  database.exec("DROP INDEX sessions_provider");
  assert.equal(cost(byProvider, "x").scanned, ROWS);
});

test("reads that end early or walk no table are not charged for one", () => {
  assert.equal(
    cost("SELECT id FROM sessions ORDER BY updated DESC LIMIT 3").scanned,
    3,
  );
  assert.equal(cost("SELECT id FROM sessions WHERE starred = 1").scanned, 0);
  assert.equal(
    cost("SELECT value FROM json_each(?)", JSON.stringify([1, 2])).scanned,
    0,
  );
  assert.equal(cost("SELECT 1").scanned, 0);
  const never = "SELECT id FROM sessions WHERE provider = 'pi' AND 0 LIMIT 9";
  assert.equal(cost(never).scanned, 0);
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
