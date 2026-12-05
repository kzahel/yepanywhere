import type { FileContentResponse } from "@yep-anywhere/shared";
import { useDeferredValue, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import styles from "./DuckDbCatalog.module.css";
import { Button } from "./ui/Button";
import { TextInput } from "./ui/Field";
import { DuckDbTableSample } from "./DuckDbTableSample";

type Tables = NonNullable<FileContentResponse["duckdbTables"]>;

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
  const [limit, setLimit] = useState(50);
  const [expanded, setExpanded] = useState<string | null>(null);
  const search = useDeferredValue(query.trim().toLowerCase());
  const matches = useMemo(
    () =>
      tables.filter(
        (table) =>
          `${table.schema}.${table.name}`.toLowerCase().includes(search) ||
          table.columns.some((column) =>
            column.name.toLowerCase().includes(search),
          ),
      ),
    [tables, search],
  );
  return (
    <section className={styles.catalog}>
      <TextInput
        className={styles.search}
        type="search"
        aria-label={t("duckdbSearch")}
        placeholder={t("duckdbSearch")}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setLimit(50);
        }}
      />
      <p>
        {t("duckdbTableCount", { count: matches.length, total: tables.length })}
      </p>
      {matches.slice(0, limit).map((table) => {
        const key = JSON.stringify([table.schema, table.name]);
        const open = expanded === key;
        return (
          <details
            key={key}
            open={open}
            onToggle={(event) => {
              if (event.currentTarget.open) setExpanded(key);
              else setExpanded((current) => (current === key ? null : current));
            }}
          >
            <summary>
              <strong>
                {table.schema}.{table.name}
              </strong>{" "}
              <small>
                {t("duckdbRowEstimate", { count: table.rows.toLocaleString() })}
              </small>
            </summary>
            {open && (
              <>
                <dl>
                  {table.columns.map((column) => (
                    <div key={column.name}>
                      <dt>{column.name}</dt>
                      <dd>{column.type}</dd>
                    </div>
                  ))}
                </dl>
                <DuckDbTableSample
                  key={file.metadata.modifiedAt}
                  projectId={projectId}
                  path={file.metadata.path}
                  table={table}
                />
              </>
            )}
          </details>
        );
      })}
      {matches.length > limit && (
        <Button onClick={() => setLimit(limit + 50)}>
          {t("preview.more")}
        </Button>
      )}
    </section>
  );
}
