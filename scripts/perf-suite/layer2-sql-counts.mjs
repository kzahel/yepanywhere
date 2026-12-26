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

/** The table a plan means by `name`, which may be the statement's alias. */
function resolveTable(name, sql, tables) {
  if (tables.has(name)) return name;
  const aliased = new RegExp(
    `\\b(?:FROM|JOIN)\\s+"?(\\w+)"?\\s+(?:AS\\s+)?"?${literal(name)}"?(?!\\w)`,
    "i",
  ).exec(sql);
  return aliased && tables.has(aliased[1]) ? aliased[1] : null;
}

/**
 * Whether a search with nothing to look up, which is how a plan shows a lone
 * `max` or `min`, is over at its first row: only if nothing filters the rows
 * and they lie in the order of an index or of the table's own `key`.
 */
const endsAtOnce = (sql, key, index) =>
  !/\bWHERE\b/i.test(sql) &&
  (index !== undefined ||
    new RegExp(
      `\\b(?:max|min)\\(\\s*(?:\\w+\\.)?"?(?:rowid${key ? `|${literal(key)}` : ""})"?\\s*\\)`,
      "i",
    ).test(sql));

/**
 * The tables a plan walks from end to end, by table or whole index. Building
 * an automatic index is such a walk; reading a partial index is not, as that
 * holds only the rows it was made to find. `tables` maps each to the column
 * its rows are kept in the order of, if any.
 */
export function scannedTables(plan, sql, tables, partialIndexes) {
  return plan.flatMap((detail) => {
    if (detail.includes("VIRTUAL TABLE")) return [];
    const step =
      /^SCAN (?:TABLE )?(\S+)(?:.* USING (?:COVERING )?INDEX (\S+))?/.exec(
        detail,
      ) ?? /^SEARCH (?:TABLE )?(\S+) USING AUTOMATIC /.exec(detail);
    const search =
      /^SEARCH (\S+)(?: USING (?:(?:COVERING )?INDEX (\S+)|PRIMARY KEY))?$/.exec(
        detail,
      );
    const [, name, index] = step ?? search ?? [];
    if (!name || partialIndexes.has(index)) return [];
    const table = resolveTable(name, sql, tables);
    if (!table || (search && endsAtOnce(sql, tables.get(table), index)))
      return [];
    return [table];
  });
}

/** A condition no row can meet: SQLite tests it before it visits any. */
const neverStarts = (sql) =>
  /\bAND 0\s*(?:LIMIT\b|ORDER\b|GROUP\b|$)/i.test(sql) &&
  !/\bOR\b/i.test(sql) &&
  sql.match(/\bSELECT\b/gi)?.length === 1;

/** Columns of one table, perhaps in order, up to a limit, and nothing else. */
const FIRST_ROWS =
  /^\s*SELECT\s(?:(?!\b(?:DISTINCT|FROM)\b)[^()])+\sFROM\s+"?\w+"?(?:\s+(?:AS\s+)?\w+)?(?:\s+ORDER\s+BY\s[^()]+?)?\s+LIMIT\s+(?:\d+|\?\d*|[:@$]\w+)\s*;?\s*$/i;

/**
 * Whether a walk visits only the rows it returns. That is so for the plainest
 * read alone: an aggregate, a filter, a sort or an offset visits rows that
 * no limit shows, so whatever is not known to stop is charged its whole table.
 */
const stopsAtLimit = (sql, plan) => plan.length === 1 && FIRST_ROWS.test(sql);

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
  /** The column a table's rows are kept in the order of, if it has one. */
  const keyColumn = (database, { name, sql }) => {
    const key = query(database, `PRAGMA table_info(${quoted(name)})`).find(
      ({ pk }) => pk === 1,
    );
    return /^INTEGER$/i.test(key?.type) || /\bWITHOUT\s+ROWID\b/i.test(sql)
      ? key?.name
      : undefined;
  };
  const describe = (database, sql) => {
    const { plans } = planned(database);
    const known = plans.get(sql);
    if (known) return known;
    const plan = query(database, `EXPLAIN QUERY PLAN ${sql}`).map(
      ({ detail }) => detail,
    );
    const found = { scans: [], stopsAtLimit: stopsAtLimit(sql, plan) };
    if (
      // A lookup says in parentheses what it looks up.
      plan.some((detail) => /^SCAN|AUTOMATIC|^SEARCH [^(]*$/.test(detail)) &&
      !neverStarts(sql)
    ) {
      const schema = query(
        database,
        "SELECT type, name, sql FROM sqlite_schema UNION ALL SELECT type, name, sql FROM sqlite_temp_schema",
      );
      found.scans = scannedTables(
        plan,
        sql,
        new Map(
          schema
            .filter(({ type }) => type === "table")
            .map((table) => [table.name, keyColumn(database, table)]),
        ),
        new Set(
          schema
            .filter(
              (row) => row.type === "index" && /\bWHERE\b/i.test(row.sql ?? ""),
            )
            .map(({ name }) => name),
        ),
      );
    }
    plans.set(sql, found);
    return found;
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
  const countScans = ({ database, sql }, returned) => {
    if (
      !/^\s*(--[^\n]*\n\s*)*(SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE)\b/i.test(
        sql,
      )
    )
      return;
    const { scans, stopsAtLimit } = describe(database, sql);
    for (const table of scans) {
      count("sqlFullScans");
      count(`scan.${table}`);
      count(
        "sqlRowsScanned",
        stopsAtLimit ? returned : tableRows(database, table),
      );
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
      if (statement) countScans(statement, returned);
      return result;
    };
  }
}
