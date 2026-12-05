import type { FileContentResponse } from "@yep-anywhere/shared";
import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { Button } from "./ui/Button";
import { Select, TextInput } from "./ui/Field";
import styles from "./DuckDbCatalog.module.css";

type Props = {
  projectId: string;
  path: string;
  table: NonNullable<FileContentResponse["duckdbTables"]>[number];
};

function displayValue(value: string | null | undefined) {
  if (value == null) return <i>NULL</i>;
  if (value.length <= 160) return value;
  const characters = Array.from(value);
  return characters.length <= 160
    ? value
    : characters.slice(0, 159).join("") + "…";
}

export function DuckDbTableSample({ projectId, path, table }: Props) {
  const { t } = useI18n();
  const [column, setColumn] = useState(table.columns[0]?.name ?? "");
  const [text, setText] = useState("");
  const base = new URLSearchParams({
    path,
    duckdbTable: table.name,
    schema: table.schema,
  });
  const [query, setQuery] = useState(base.toString());
  return (
    <>
      <form
        className={styles.filter}
        onSubmit={(event) => {
          event.preventDefault();
          if (text) {
            base.set("column", column);
            base.set("text", text);
          }
          setQuery(base.toString());
        }}
      >
        <Select
          aria-label={t("duckdbColumn")}
          value={column}
          onChange={(event) => setColumn(event.target.value)}
        >
          {table.columns.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
            </option>
          ))}
        </Select>
        <div className={styles.valueFilter}>
          <TextInput
            className={styles.valueSearch}
            type="search"
            aria-label={t("duckdbValue")}
            placeholder={t("duckdbValue")}
            value={text}
            maxLength={256}
            onChange={(event) => setText(event.target.value)}
          />
          <Button type="submit">{t("webSearch.search")}</Button>
        </div>
      </form>
      <SampleRows
        key={query}
        projectId={projectId}
        query={query}
        totalColumns={table.columns.length}
      />
    </>
  );
}

function SampleRows({
  projectId,
  query,
  totalColumns,
}: {
  projectId: string;
  query: string;
  totalColumns: number;
}) {
  const { t } = useI18n();
  const { transport } = useCurrentSourceRuntime();
  const [rows, setRows] = useState<FileContentResponse["duckdbRows"] | null>();
  useEffect(() => {
    const controller = new AbortController();
    transport
      .fetch<FileContentResponse>(
        `/projects/${encodeURIComponent(projectId)}/files?${query}`,
        { signal: controller.signal },
      )
      .then((data) => {
        if (!controller.signal.aborted) setRows(data.duckdbRows ?? null);
      })
      .catch(() => {
        if (!controller.signal.aborted) setRows(null);
      });
    return () => controller.abort();
  }, [transport, projectId, query]);
  if (!rows)
    return (
      <p role="status">
        {t(rows === null ? "duckdbUnavailable" : "duckdbLoading")}
      </p>
    );
  if (!rows.length) return <p role="status">{t("duckdbNoRows")}</p>;
  const columns = Object.keys(rows[0]!);
  const filtered = new URLSearchParams(query).has("text");
  const label = filtered
    ? rows.length === 1
      ? "duckdbMatchOne"
      : "duckdbMatches"
    : rows.length === 1
      ? "duckdbSampleOne"
      : "duckdbSample";
  return (
    <div className={styles.sample}>
      <table>
        <caption>
          {t(label, { count: rows.length })}
          {columns.length < totalColumns &&
            ` · ${t("duckdbColumnCount", { count: columns.length, total: totalColumns })}`}
        </caption>
        <thead>
          <tr>
            {columns.map((name) => (
              <th key={name} scope="col">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              {columns.map((name) => (
                <td key={name}>{displayValue(row[name])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
