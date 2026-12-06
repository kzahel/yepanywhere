import type { FileContentResponse } from "@yep-anywhere/shared";
import {
  type CSSProperties,
  startTransition,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useI18n } from "../i18n";
import styles from "./DuckDbCatalog.module.css";
import { ButtonBase, IconButton } from "./ui/Button";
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
  const pane = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(100);
  const adjustZoom = useCallback((steps: number) => {
    setZoom((old) => Math.max(60, Math.min(200, old + steps)));
  }, []);
  useEffect(() => {
    const element = pane.current;
    function wheel(event: WheelEvent) {
      if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
      event.preventDefault();
      const delta =
        event.deltaMode === 0 ? Math.min(10, Math.abs(event.deltaY)) : 10;
      adjustZoom(-Math.sign(event.deltaY) * delta);
    }
    element?.addEventListener("wheel", wheel, { passive: false });
    return () => element?.removeEventListener("wheel", wheel);
  }, [adjustZoom]);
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
      <div
        ref={pane}
        id={paneId}
        className={styles.pane}
        style={{ "--sample-scale": zoom / 100 } as CSSProperties}
      >
        {active ? (
          <section aria-label={`${active.schema}.${active.name}`}>
            <DuckDbTableSample
              key={JSON.stringify([selected, file.metadata.modifiedAt])}
              projectId={projectId}
              path={file.metadata.path}
              table={active}
              zoomControls={
                <span className={styles.zoom}>
                  <IconButton
                    size="dense"
                    label={t("duckdbZoomOut")}
                    disabled={zoom <= 60}
                    onClick={() => adjustZoom(-10)}
                  >
                    −
                  </IconButton>
                  <span>{Math.round(zoom)}%</span>
                  <IconButton
                    size="dense"
                    label={t("duckdbZoomIn")}
                    disabled={zoom >= 200}
                    onClick={() => adjustZoom(10)}
                  >
                    +
                  </IconButton>
                </span>
              }
            />
          </section>
        ) : (
          matches.length > 0 && <p>{t("duckdbPicker")}</p>
        )}
      </div>
    </section>
  );
}
