import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { promisify } from "node:util";
import type { FileContentResponse } from "@yep-anywhere/shared";

const run = promisify(execFile);
const catalogQuery = `
  SELECT t.schema_name AS schema, t.table_name AS name, t.estimated_size AS rows,
         system.main.list(system.main.struct_pack(name := c.column_name, type := c.data_type)
              ORDER BY c.column_index) AS columns
  FROM system.main.duckdb_tables() t
  JOIN system.main.duckdb_columns() c USING (database_oid, schema_oid, table_oid)
  WHERE NOT t.internal
  GROUP BY ALL ORDER BY schema, name`;

async function queryDuckDb<T>(
  path: string,
  sql: string,
): Promise<T | undefined> {
  if (
    process.env.YEP_DUCKDB_PREVIEW === "false" ||
    !/\.(duckdb|ddb)$/i.test(path)
  )
    return undefined;
  try {
    const { stdout } = await run(
      "duckdb",
      [
        "-init",
        devNull,
        "-safe",
        "-readonly",
        "-bail",
        "-batch",
        "-json",
        path,
        "-c",
        sql,
      ],
      {
        timeout: 5000,
        killSignal: "SIGKILL",
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
    );
    return JSON.parse(stdout.trim() || "[]");
  } catch {
    return undefined;
  }
}

export function readDuckDbCatalog(path: string) {
  return queryDuckDb<NonNullable<FileContentResponse["duckdbTables"]>>(
    path,
    catalogQuery,
  );
}

function literal(value: string) {
  return "'" + value.replaceAll("'", "''") + "'";
}

export function readDuckDbRows(
  path: string,
  schema: string,
  table: string,
  column: string,
  text: string,
) {
  const target = `database_name = system.main.current_database() AND schema_name = ${literal(schema)} AND table_name = ${literal(table)}`;
  const identifier = '"' + column.replaceAll('"', '""') + '"';
  const filter = text
    ? `WHERE system.main.contains(system.main.lower(CAST(sample.${identifier} AS VARCHAR)), system.main.lower(${literal(text)}))`
    : "";
  // Resolve only a base table in this file, in the same snapshot as the scan.
  return queryDuckDb<NonNullable<FileContentResponse["duckdbRows"]>>(
    path,
    `
    BEGIN;
    SET VARIABLE target = (SELECT '"' || system.main.replace(database_name, '"', '""') || '"."' ||
      system.main.replace(schema_name, '"', '""') || '"."' || system.main.replace(table_name, '"', '""') || '"'
      FROM system.main.duckdb_tables() WHERE NOT internal AND ${target});
    SET VARIABLE cols = (SELECT system.main.list(column_name) FROM
      (SELECT column_name FROM system.main.duckdb_columns() WHERE ${target}
       ORDER BY (column_name = ${literal(column)}) DESC, column_index LIMIT 12));
    SELECT system.main.left(CAST(COLUMNS(system.main.getvariable('cols')) AS VARCHAR), 161) AS "\\0"
    FROM system.main.query_table(system.main.getvariable('target')) AS sample ${filter} LIMIT 5;
    COMMIT;`,
  );
}
