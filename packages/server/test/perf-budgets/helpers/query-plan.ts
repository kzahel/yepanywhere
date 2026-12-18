import type {
  SqliteDatabase,
  SqliteValue,
} from "../../../src/storage/sqlite.js";

export interface QueryPlanRow {
  id: number;
  parent: number;
  notused: number;
  detail: string;
}

export interface AssertQueryPlanOptions {
  /** Table names permitted to be scanned (for example tiny constant lookup tables). */
  allowedScanTables?: readonly string[];
  /**
   * When set, only flag full-table scans on tables matching one of these names
   * or patterns. When omitted, any non-virtual stored table SCAN fails.
   */
  targetTables?: readonly (string | RegExp)[];
  /** Optional pattern that at least one plan row's `detail` must satisfy. */
  requireDetail?: RegExp;
  /** Optional label included in failure messages. */
  label?: string;
}

const SCAN_DETAIL_RE = /^SCAN\s+(?:TABLE\s+)?(\S+)/i;

export function explainQueryPlan(
  db: SqliteDatabase,
  sql: string,
  params: readonly SqliteValue[] = [],
): QueryPlanRow[] {
  const statement = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  try {
    return statement.all<QueryPlanRow>(...params);
  } finally {
    statement.finalize();
  }
}

function isAllowedScan(
  detail: string,
  table: string,
  options: AssertQueryPlanOptions,
): boolean {
  const upperDetail = detail.toUpperCase();
  // Constant rows, subqueries, and parameter-bound virtual tables (json_each)
  // are not full scans over persisted SQLite tables.
  if (
    upperDetail.startsWith("SCAN CONSTANT ROW") ||
    upperDetail.includes("VIRTUAL TABLE") ||
    table.toUpperCase() === "SUBQUERY"
  ) {
    return true;
  }
  if (
    options.allowedScanTables?.some(
      (allowed) => allowed.toLowerCase() === table.toLowerCase(),
    )
  ) {
    return true;
  }
  if (options.targetTables && options.targetTables.length > 0) {
    const targeted = options.targetTables.some((pattern) =>
      typeof pattern === "string"
        ? pattern.toLowerCase() === table.toLowerCase()
        : pattern.test(table),
    );
    return !targeted;
  }
  return false;
}

/**
 * Run `EXPLAIN QUERY PLAN` for `sql` and fail if SQLite chooses a full-table
 * `SCAN` (including full covering-index `SCAN`) over any non-exempt table, or
 * if `options.requireDetail` is not matched.
 */
export function assertNoFullTableScan(
  db: SqliteDatabase,
  sql: string,
  params: readonly SqliteValue[] = [],
  options: AssertQueryPlanOptions = {},
): QueryPlanRow[] {
  const plan = explainQueryPlan(db, sql, params);
  const violations: string[] = [];

  for (const row of plan) {
    const match = SCAN_DETAIL_RE.exec(row.detail.trim());
    if (!match) continue;
    const table = match[1]!;
    if (!isAllowedScan(row.detail, table, options)) {
      violations.push(row.detail);
    }
  }

  const normalizedSql = sql.replace(/\s+/g, " ").trim();
  const formattedPlan = plan.map((row) => `  - ${row.detail}`).join("\n");
  const prefix = options.label ? `[${options.label}] ` : "";

  if (violations.length > 0) {
    throw new Error(
      `${prefix}Query plan contains full-table SCAN (${violations.join("; ")}).\n` +
        `SQL: ${normalizedSql}\n` +
        `Plan:\n${formattedPlan}`,
    );
  }

  if (
    options.requireDetail &&
    !plan.some((row) => options.requireDetail!.test(row.detail))
  ) {
    throw new Error(
      `${prefix}Query plan did not match required detail ${options.requireDetail}.\n` +
        `SQL: ${normalizedSql}\n` +
        `Plan:\n${formattedPlan}`,
    );
  }

  return plan;
}
