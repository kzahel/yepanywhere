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
  /** Table names permitted to be scanned without an index. */
  allowedScanTables?: readonly string[];
  /**
   * When set, only flag unindexed full-table scans on tables matching one of
   * these names or patterns (resolving SQL `FROM t AS a` / `FROM t a` aliases).
   * When omitted, any unindexed scan of a non-virtual stored table fails.
   */
  targetTables?: readonly (string | RegExp)[];
  /** Optional pattern that at least one plan row's `detail` must satisfy. */
  requireDetail?: RegExp;
  /** Optional label included in failure messages. */
  label?: string;
}

const SCAN_DETAIL_RE = /^SCAN\s+(?:TABLE\s+)?(\S+)(?:\s+AS\s+(\S+))?/i;
const INDEXED_SCAN_RE =
  /\bUSING\s+(?:COVERING\s+INDEX|INDEX|INTEGER\s+PRIMARY\s+KEY)\b/i;

const SQL_CLAUSE_KEYWORDS = new Set([
  "WHERE",
  "ON",
  "USING",
  "ORDER",
  "GROUP",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "OUTER",
  "CROSS",
  "NATURAL",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "WINDOW",
  "SET",
  "VALUES",
  "SELECT",
  "INDEXED",
  "NOT",
]);

function skipWs(sql: string, start: number): number {
  let i = start;
  while (i < sql.length && /\s/.test(sql[i]!)) i += 1;
  return i;
}

function skipBalancedParens(sql: string, start: number): number {
  let i = start;
  let depth = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return i;
}

function readSqlIdent(
  sql: string,
  start: number,
): { ident: string; quoted: boolean; next: number } | null {
  const i = skipWs(sql, start);
  if (i >= sql.length) return null;
  const ch = sql[i]!;
  if (ch === '"' || ch === "`") {
    let end = i + 1;
    let out = "";
    while (end < sql.length) {
      if (sql[end] === ch) {
        if (sql[end + 1] === ch) {
          out += ch;
          end += 2;
          continue;
        }
        return { ident: out, quoted: true, next: end + 1 };
      }
      out += sql[end]!;
      end += 1;
    }
    return { ident: out, quoted: true, next: end };
  }
  if (ch === "[") {
    const close = sql.indexOf("]", i + 1);
    if (close === -1) return null;
    return { ident: sql.slice(i + 1, close), quoted: true, next: close + 1 };
  }
  if (/[A-Za-z_]/.test(ch)) {
    let end = i + 1;
    while (end < sql.length && /[\w$]/.test(sql[end]!)) end += 1;
    return { ident: sql.slice(i, end), quoted: false, next: end };
  }
  return null;
}

function parseTableRef(
  sql: string,
  start: number,
  aliases: Map<string, string>,
): number {
  let cursor = skipWs(sql, start);
  if (cursor >= sql.length) return cursor;

  // Subquery table source: `(SELECT ...) [AS] alias`
  if (sql[cursor] === "(") {
    cursor = skipBalancedParens(sql, cursor);
    const maybeAs = readSqlIdent(sql, cursor);
    if (maybeAs && !maybeAs.quoted && maybeAs.ident.toUpperCase() === "AS") {
      const subAlias = readSqlIdent(sql, maybeAs.next);
      return subAlias ? subAlias.next : maybeAs.next;
    }
    if (
      maybeAs &&
      (maybeAs.quoted || !SQL_CLAUSE_KEYWORDS.has(maybeAs.ident.toUpperCase()))
    ) {
      return maybeAs.next;
    }
    return cursor;
  }

  const first = readSqlIdent(sql, cursor);
  if (!first) return cursor;
  let table = first.ident;
  cursor = first.next;

  // Optional `schema.table`
  const afterDot = skipWs(sql, cursor);
  if (sql[afterDot] === ".") {
    const second = readSqlIdent(sql, afterDot + 1);
    if (second) {
      table = second.ident;
      cursor = second.next;
    }
  }

  // Optional table-valued function arguments `json_each(?)`
  const afterTable = skipWs(sql, cursor);
  if (sql[afterTable] === "(") {
    cursor = skipBalancedParens(sql, afterTable);
  }

  // Optional `[AS] alias`
  const nextTok = readSqlIdent(sql, cursor);
  if (nextTok) {
    if (!nextTok.quoted && nextTok.ident.toUpperCase() === "AS") {
      const aliasTok = readSqlIdent(sql, nextTok.next);
      if (aliasTok) {
        aliases.set(aliasTok.ident.toLowerCase(), table);
        return aliasTok.next;
      }
    } else if (
      nextTok.quoted ||
      !SQL_CLAUSE_KEYWORDS.has(nextTok.ident.toUpperCase())
    ) {
      aliases.set(nextTok.ident.toLowerCase(), table);
      return nextTok.next;
    }
  }
  return cursor;
}

/**
 * Extract `alias -> tableName` mappings from SQL `FROM` (including
 * comma-separated `FROM u, t AS a`) and `JOIN` clauses so `targetTables` and
 * `allowedScanTables` match even when SQLite prints `SCAN <alias>` instead of
 * `SCAN <table> AS <alias>`.
 */
function extractTableAliases(sql: string): Map<string, string> {
  const aliases = new Map<string, string>();
  const stripped = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, "''");

  const keywordRe = /\b(FROM|JOIN)\b/gi;
  for (const match of stripped.matchAll(keywordRe)) {
    const keyword = match[1]!.toUpperCase();
    let cursor = parseTableRef(
      stripped,
      match.index + match[0].length,
      aliases,
    );
    if (keyword === "FROM") {
      for (;;) {
        const commaPos = skipWs(stripped, cursor);
        if (stripped[commaPos] !== ",") break;
        cursor = parseTableRef(stripped, commaPos + 1, aliases);
      }
    }
  }
  return aliases;
}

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

function matchesNameList(
  candidates: readonly string[],
  patterns: readonly (string | RegExp)[],
): boolean {
  return candidates.some((candidate) =>
    patterns.some((pattern) =>
      typeof pattern === "string"
        ? pattern.toLowerCase() === candidate.toLowerCase()
        : pattern.test(candidate),
    ),
  );
}

function isAllowedScan(
  detail: string,
  candidates: readonly string[],
  options: AssertQueryPlanOptions,
): boolean {
  const upperDetail = detail.toUpperCase();
  // Indexed scans (e.g. `SCAN t USING COVERING INDEX` for ORDER BY ... LIMIT),
  // constant rows, subqueries, and parameter-bound virtual tables (json_each)
  // are not unindexed full-table scans.
  if (
    INDEXED_SCAN_RE.test(detail) ||
    upperDetail.startsWith("SCAN CONSTANT ROW") ||
    upperDetail.includes("VIRTUAL TABLE") ||
    candidates.some((name) => name.toUpperCase() === "SUBQUERY")
  ) {
    return true;
  }
  if (
    options.allowedScanTables &&
    matchesNameList(candidates, options.allowedScanTables)
  ) {
    return true;
  }
  if (options.targetTables && options.targetTables.length > 0) {
    return !matchesNameList(candidates, options.targetTables);
  }
  return false;
}

/**
 * Run `EXPLAIN QUERY PLAN` for `sql` and fail if SQLite chooses an unindexed
 * full-table `SCAN` over any non-exempt table, or if `options.requireDetail`
 * is not matched. Index-backed scans (`USING INDEX`, `USING COVERING INDEX`,
 * `USING INTEGER PRIMARY KEY`) are permitted.
 */
export function assertNoFullTableScan(
  db: SqliteDatabase,
  sql: string,
  params: readonly SqliteValue[] = [],
  options: AssertQueryPlanOptions = {},
): QueryPlanRow[] {
  const plan = explainQueryPlan(db, sql, params);
  const aliases = extractTableAliases(sql);
  const violations: string[] = [];

  for (const row of plan) {
    const match = SCAN_DETAIL_RE.exec(row.detail.trim());
    if (!match) continue;
    const primary = match[1]!;
    const explicitAlias = match[2];
    const candidates = [primary];
    if (explicitAlias) candidates.push(explicitAlias);
    const resolvedFromAlias = aliases.get(primary.toLowerCase());
    if (resolvedFromAlias) candidates.push(resolvedFromAlias);

    if (!isAllowedScan(row.detail, candidates, options)) {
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
