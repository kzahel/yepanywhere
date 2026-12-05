import type { FileContentResponse } from "@yep-anywhere/shared";
import { startTransition, useId, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import styles from "./DuckDbCatalog.module.css";
import { ButtonBase } from "./ui/Button";
import { Select, TextInput } from "./ui/Field";
import { DuckDbTableSample } from "./DuckDbTableSample";

type Tables = NonNullable<FileContentResponse["duckdbTables"]>;

function tableKey(table: Tables[number]) {
  return JSON.stringify([table.schema, table.name]);
}

export function DuckDbCatalog({
  tables,
  file,
  projectId,
}: {
  tables: Tables;
  file: FileContentResponse;
  projectId: string;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const ranked = useMemo(
    () => [...tables].sort((a, b) => b.rows - a.rows),
    [tables],
  );
  const [selected, setSelected] = useState(
    ranked[0] ? tableKey(ranked[0]) : "",
  );
  const paneId = useId();
  const search = query.trim().toLowerCase();
  const matches = useMemo(
    () =>
      ranked.filter(
        (table) =>
          `${table.schema}.${table.name}`.toLowerCase().includes(search) ||
          table.columns.some((column) =>
            column.name.toLowerCase().includes(search),
          ),
      ),
    [ranked, search],
  );
  const active = matches.find((table) => tableKey(table) === selected);
  return (
    <section className={styles.catalog}>
      <div className={styles.navigator}>
        <TextInput
          className={styles.search}
          type="search"
          aria-label={t("duckdbSearch")}
          placeholder={t("duckdbCatalogSearch")}
          onChange={(event) => {
            const text = event.target.value;
            startTransition(() => setQuery(text));
          }}
        />
        <p>
          {t(search ? "duckdbTableCount" : "duckdbAllTables", {
            count: matches.length,
            total: tables.length,
          })}
        </p>
        <div className={styles.tableList}>
          {matches.map((table) => (
            <ButtonBase
              key={tableKey(table)}
              className={styles.tableName}
              aria-label={`${table.schema}.${table.name}`}
              aria-current={table === active || undefined}
              aria-controls={paneId}
              onClick={() => setSelected(tableKey(table))}
            >
              {table.name}
              <small className={styles.tableMeta}>
                {table.schema} ·{" "}
                {t("duckdbRowEstimate", { count: table.rows.toLocaleString() })}
              </small>
            </ButtonBase>
          ))}
        </div>
        {matches.length > 0 && (
          <Select
            className={styles.picker}
            aria-label={t("duckdbPicker")}
            value={active ? selected : ""}
            onChange={(event) => setSelected(event.target.value)}
          >
            {!active && <option value="">{t("duckdbPicker")}</option>}
            {matches.map((table) => (
              <option key={tableKey(table)} value={tableKey(table)}>
                {table.schema}.{table.name}
              </option>
            ))}
          </Select>
        )}
      </div>
      <div id={paneId} className={styles.pane}>
        {active ? (
          <section aria-label={`${active.schema}.${active.name}`}>
            <DuckDbTableSample
              key={JSON.stringify([selected, file.metadata.modifiedAt])}
              projectId={projectId}
              path={file.metadata.path}
              table={active}
            />
          </section>
        ) : (
          matches.length > 0 && <p>{t("duckdbPicker")}</p>
        )}
      </div>
    </section>
  );
}
