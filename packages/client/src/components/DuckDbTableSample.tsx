import type { FileContentResponse } from "@yep-anywhere/shared";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useI18n } from "../i18n";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { Button, IconButton } from "./ui/Button";
import { Select, TextInput } from "./ui/Field";
import styles from "./DuckDbCatalog.module.css";
import { type HeaderOffset, sampleColumnGroups } from "./duckDbColumnLayout";

type Props = {
  projectId: string;
  path: string;
  zoomControls: ReactNode;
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

export function DuckDbTableSample({
  projectId,
  path,
  table,
  zoomControls,
}: Props) {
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
        {zoomControls}
      </form>
      <SampleRows
        key={query}
        projectId={projectId}
        query={query}
        schema={table.columns}
      />
      <details>
        <summary>
          {t("duckdbSchema", { count: table.columns.length })} ·{" "}
          {t("duckdbRowEstimate", { count: table.rows.toLocaleString() })}
        </summary>
        <dl>
          {table.columns.map((c) => (
            <div key={c.name}>
              <dt>{c.name}</dt>
              <dd>{c.type}</dd>
            </div>
          ))}
        </dl>
      </details>
    </>
  );
}

function SampleRows({
  projectId,
  query,
  schema,
}: {
  projectId: string;
  query: string;
  schema: Props["table"]["columns"];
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
  return (
    <SampleGrid
      rows={rows}
      schema={schema}
      filtered={new URLSearchParams(query).has("text")}
    />
  );
}

function SampleGrid({
  rows,
  schema,
  filtered,
}: {
  rows: NonNullable<FileContentResponse["duckdbRows"]>;
  schema: Props["table"]["columns"];
  filtered: boolean;
}) {
  const { t } = useI18n();
  const sample = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLTableElement>(null);
  const [layout, setLayout] = useState<ReturnType<typeof sampleColumnGroups>>();
  useLayoutEffect(() => {
    const ruler = measure.current!;
    const area = sample.current!;
    const resize = () => {
      const next = sampleColumnGroups(ruler, Math.max(1, area.clientWidth - 2));
      setLayout((old) =>
        JSON.stringify(old) === JSON.stringify(next) ? old : next,
      );
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(area);
    observer.observe(ruler);
    return () => observer.disconnect();
  }, []);
  const columns = Object.keys(rows[0]!);
  const numbered = (layout?.groups.length ?? 0) > 1;
  const [autoCount, setAutoCount] = useState(rows.length);
  const [manualCount, setManualCount] = useState<number>();
  const count = filtered ? rows.length : (manualCount ?? autoCount);
  useLayoutEffect(() => {
    if (!layout || filtered || manualCount !== undefined) return;
    const area = sample.current!;
    const body = area.closest<HTMLElement>("[data-file-viewer-body]")!;
    const pane = area.closest<HTMLElement>(`.${styles.pane}`)!;
    const summary = area.nextElementSibling!.querySelector("summary")!;
    function fitRows() {
      const tables = Array.from(
        area.querySelectorAll<HTMLTableElement>(":scope > table"),
      );
      const specimens = tables.flatMap((table) =>
        Array.from(table.tBodies[0]!.rows),
      );
      for (const tr of specimens) tr.hidden = false;
      const limit = Math.min(
        window.innerHeight,
        body.getBoundingClientRect().bottom,
      );
      let excess =
        summary.getBoundingClientRect().bottom +
        body.scrollTop +
        pane.scrollTop -
        limit;
      let n = rows.length;
      while (n > 1 && (excess > 0 || (numbered && n > 3))) {
        n--;
        for (const table of tables)
          excess -= table.tBodies[0]!.rows[n]!.getBoundingClientRect().height;
      }
      for (const tr of specimens) tr.hidden = tr.sectionRowIndex >= n;
      setAutoCount(n);
    }
    fitRows();
    const observer = new ResizeObserver(fitRows);
    observer.observe(body);
    window.addEventListener("resize", fitRows);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fitRows);
    };
  }, [layout, filtered, manualCount, numbered, rows]);
  const label = filtered
    ? rows.length === 1
      ? "duckdbMatchOne"
      : "duckdbMatches"
    : count === 1
      ? "duckdbSampleOne"
      : "duckdbSample";
  function grid(
    group: string[],
    numbered: boolean,
    shown: number,
    offsets?: HeaderOffset[],
  ) {
    return (
      <>
        <thead>
          <tr>
            {numbered && <th scope="col">#</th>}
            {group.map((name, i) => (
              <th key={name} scope="col">
                <span
                  className={styles.heading}
                  style={{
                    flexDirection:
                      i % 2 && offsets ? "column-reverse" : undefined,
                  }}
                >
                  <strong style={{ marginInlineStart: offsets?.[i]?.name }}>
                    {name}
                  </strong>
                  <small style={{ marginInlineStart: offsets?.[i]?.type }}>
                    {schema.find((c) => c.name === name)?.type}
                  </small>
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index} hidden={index >= shown}>
              {numbered && <th scope="row">{index + 1}</th>}
              {group.map((name) => (
                <td key={name}>
                  <span>{displayValue(row[name])}</span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </>
    );
  }
  let start = 0;
  return (
    <div ref={sample} className={styles.sample}>
      <div className={styles.ruler} aria-hidden="true">
        <table ref={measure}>{grid(columns, true, rows.length)}</table>
      </div>
      <p>
        {!filtered && rows.length > 1 && (
          <IconButton
            size="dense"
            variant="ghost"
            label={t("duckdbFewerRows")}
            disabled={count <= 1}
            onClick={() => setManualCount(count - 1)}
          >
            −
          </IconButton>
        )}
        <span>{t(label, { count })}</span>
        {!filtered && rows.length > 1 && (
          <IconButton
            size="dense"
            variant="ghost"
            label={t("duckdbMoreRows")}
            disabled={count >= rows.length}
            onClick={() => setManualCount(count + 1)}
          >
            +
          </IconButton>
        )}
        {columns.length < schema.length &&
          ` · ${t("duckdbColumnCount", { count: columns.length, total: schema.length })}`}
      </p>
      {layout?.groups.map(({ widths, offsets }) => {
        const group = columns.slice(start, start + widths.length);
        start += widths.length;
        const sizes = numbered ? [layout.numberWidth, ...widths] : widths;
        return (
          <table
            key={group[0]}
            className={offsets ? styles.stagger : undefined}
            style={{ width: sizes.reduce((a, b) => a + b, 0) }}
          >
            <colgroup>
              {sizes.map((width, i) => (
                <col key={i} style={{ width }} />
              ))}
            </colgroup>
            {grid(group, numbered, count, offsets)}
          </table>
        );
      })}
    </div>
  );
}
