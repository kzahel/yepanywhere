/**
 * Counts the SQL one thread runs. Rows returned say nothing of rows visited: a
 * lookup that lost its index still returns one. So each statement's query plan
 * is read once per schema, and every run of a plan that walks a whole table is
 * charged that table's rows. Shared by the server preload and its SQLite worker.
 */
import { sqlKind } from "./layer2-work-counts.mjs";

/** How long a table's row count is trusted before it is counted again. */
const TABLE_SIZE_MS = 1_000;

const quoted = (name) => `"${name.replaceAll('"', '""')}"`;
/** `name` as a pattern, for finding what a statement calls by it. */
const literal = (name) => name.replace(/[^\w]/g, "\\$&");

/** The table a plan means by `name`, which may be an alias given in `sql`. */
function resolveTable(name, sql, tables) {
  if (tables.has(name)) return name;
  const aliased = new RegExp(
    `\\b(?:FROM|JOIN)\\s+"?(\\w+)"?\\s+(?:AS\\s+)?"?${literal(name)}"?(?!\\w)`,
    "i",
  ).exec(sql);
  return aliased && tables.has(aliased[1]) ? aliased[1] : null;
}

/**
 * A step that may visit every row: a scan, the building of an automatic index,
 * and a search that does not say in parentheses what it looks up, which is how
 * a plan shows `max` and `min`. Such a step can end early, at a limit or at the
 * first row of an index, but neither the plan nor the statement says so
 * reliably, so none is taken to.
 */
const WALK =
  /^(?:SCAN|SEARCH(?= \S+ USING AUTOMATIC |[^(]*$)) (\S+)(?:.* USING (?:COVERING )?INDEX (\S+))?/;

/**
 * The tables a plan walks, by table or whole index. Reading a partial index is
 * no walk, as that holds only the rows it was made to find. `sql` is the
 * statement and the views it may read through.
 */
function walkedTables(plan, sql, tables, partialIndexes) {
  return plan.flatMap((detail) => {
    const [, name, index] = WALK.exec(detail) ?? [];
    if (!name || detail.includes("VIRTUAL TABLE") || partialIndexes.has(index))
      return [];
    return resolveTable(name, sql, tables) ?? [];
  });
}

/** A condition no row can meet: SQLite tests it before it visits any. */
const neverStarts = (sql, plan) =>
  plan.length === 1 &&
  /\bAND 0\s*(?:LIMIT\b|ORDER\b|GROUP\b|$)/i.test(sql) &&
  !/\bOR\b/i.test(sql);

/**
 * Patch the driver so that `count(metric, amount)` hears of everything run
 * through it from here on.
 */
export function countSql({ DatabaseSync, StatementSync }, count) {
  const { prepare, exec } = DatabaseSync.prototype;
  const { all, get } = StatementSync.prototype;
  const statements = new WeakMap();
  const databases = new WeakMap();
  const query = (database, sql) => all.call(prepare.call(database, sql));

  /** Changes whenever a table or index does, and with it any plan. */
  const schemaVersion = (known) =>
    known.versions
      .map((statement) => get.call(statement).schema_version)
      .join();
  const planned = (database) => {
    let known = databases.get(database);
    if (!known) {
      known = {
        versions: ["main", "temp"].map((schema) =>
          prepare.call(database, `PRAGMA ${schema}.schema_version`),
        ),
        sizes: new Map(),
      };
      databases.set(database, known);
    }
    const version = schemaVersion(known);
    if (known.version !== version) {
      known.version = version;
      known.plans = new Map();
    }
    return known;
  };
  /** The tables one run of `sql` walks. */
  const walksOf = (database, sql) => {
    const { plans } = planned(database);
    const known = plans.get(sql);
    if (known) return known;
    const plan = query(database, `EXPLAIN QUERY PLAN ${sql}`).map(
      ({ detail }) => detail,
    );
    let walks = [];
    if (plan.some((detail) => WALK.test(detail)) && !neverStarts(sql, plan)) {
      const schema = query(
        database,
        "SELECT type, name, sql FROM sqlite_schema UNION ALL SELECT type, name, sql FROM sqlite_temp_schema",
      );
      const ofType = (wanted) => schema.filter(({ type }) => type === wanted);
      const names = (rows) => new Set(rows.map(({ name }) => name));
      walks = walkedTables(
        plan,
        [sql, ...ofType("view").map((view) => view.sql)].join("\n"),
        names(ofType("table")),
        names(
          ofType("index").filter((row) => /\bWHERE\b/i.test(row.sql ?? "")),
        ),
      );
    }
    plans.set(sql, walks);
    return walks;
  };
  const tableRows = (database, table) => {
    const { sizes } = databases.get(database);
    if (!(performance.now() - sizes.get(table)?.at < TABLE_SIZE_MS)) {
      const sized = prepare.call(
        database,
        `SELECT count(*) AS total FROM ${quoted(table)}`,
      );
      sizes.set(table, {
        at: performance.now(),
        rows: get.call(sized).total,
      });
    }
    return sizes.get(table).rows;
  };
  const countScans = ({ database, sql }) => {
    if (
      !/^\s*(--[^\n]*\n\s*)*(SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE)\b/i.test(
        sql,
      )
    )
      return;
    for (const table of walksOf(database, sql)) {
      count("sqlFullScans");
      count(`scan.${table}`);
      count("sqlRowsScanned", tableRows(database, table));
    }
  };

  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = prepare.call(this, sql, ...args);
    statements.set(statement, { database: this, kind: sqlKind(sql), sql });
    return statement;
  };
  DatabaseSync.prototype.exec = function (sql) {
    if (sqlKind(sql) === "write") count("sqlWrites");
    return exec.call(this, sql);
  };
  for (const method of ["all", "get", "run"]) {
    const original = StatementSync.prototype[method];
    StatementSync.prototype[method] = function (...args) {
      const result = original.apply(this, args);
      const statement = statements.get(this);
      const returned =
        method === "all" ? result.length : Number(result !== undefined);
      if (statement?.kind === "write") {
        count("sqlWrites");
        count("sqlRowsWritten", method === "run" ? Number(result.changes) : 1);
      } else {
        count("sqlQueries");
        count("sqlRowsRead", returned);
      }
      if (statement) countScans(statement);
      return result;
    };
  }
}
