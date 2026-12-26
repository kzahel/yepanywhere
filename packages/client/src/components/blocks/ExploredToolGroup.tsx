import itemStyles from "../RenderItemComponent.module.css";
import styles from "./ExploredToolGroup.module.css";
import timelineStyles from "../TranscriptTimeline.module.css";
import rowsStyles from "./ToolCallRow.module.css";
import {
  type ComponentProps,
  type CSSProperties,
  memo,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRememberedDisclosureState } from "../../contexts/RememberedDisclosureStateContext";
import { useOptionalSessionMetadata } from "../../contexts/SessionMetadataContext";
import { useI18n } from "../../i18n";
import { MESSAGE_STALE_THRESHOLD_MS } from "../../lib/messageAge";
import {
  getExplorationKind,
  getExploredEntryFallbackSummary,
} from "../../lib/sessionDetail/exploration";
import { getLatestRenderItemsTimestampMs } from "../../lib/sessionDetail/renderItems";
import {
  estimateExplorationGroupHeightPx,
  getExplorationEntryDisplayLabel,
  isCanonicalExplorationEntry,
} from "../../lib/sessionDetail/explorationPresentation";
import type {
  ExplorationEntry,
  ExplorationParent,
  ExplorationProjection,
} from "../../lib/sessionDetail/explorationProjection";
import { absentBodyIds } from "../../lib/sessionDetail/trimmedRows";
import { makeDisplayPath } from "../../lib/text";
import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import { MessageAge } from "../MessageAge";
import {
  collectExploredImages,
  ExploredImageStrip,
} from "./ExploredImageStrip";
import { toolRegistry } from "../renderers/tools";
import { effectiveInvocationError } from "@yep-anywhere/shared/transcript/toolError";
import type { RenderContext } from "../renderers/types";
import { SessionFilePathLink } from "../SessionFilePathLink";
import { getToolSummary } from "../tools/summaries";
import { ButtonBase } from "../ui/Button";
import {
  AbsentBodiesFailure,
  AbsentBodiesLoading,
  AbsentBodyRow,
} from "./AbsentBodyRow";
import { ToolCallRow } from "./ToolCallRow";

const exploredStatusClasses: Readonly<Record<string, string | undefined>> = {
  pending: styles["status-pending"],
  error: styles["status-error"],
};
interface Props {
  id: string;
  projection: ExplorationProjection;
  sessionProvider?: string;
  staleNowMs?: number;
}

function statusGlyph(status: ToolCallItem["status"]): string {
  switch (status) {
    case "pending":
      return ".";
    case "error":
      return "!";
    case "aborted":
      return "x";
    case "incomplete":
      return "?";
    case "complete":
      return "";
  }
}

function renderEntrySummary(
  item: ToolCallItem,
  sessionProvider: string | undefined,
  projectPath: string | null | undefined,
) {
  const kind = getExplorationKind(item.toolName);
  const result = item.toolResult?.structured ?? item.toolResult?.content;
  const isComplete = item.status === "complete";
  const isError = effectiveInvocationError(item);
  const context: RenderContext = {
    isStreaming: item.status === "pending",
    theme: "dark",
    toolUseId: item.id,
    toolResultMedia: item.toolResult?.media,
    provider: sessionProvider,
    projectPath,
  };

  // Only a renderer that understood this record can supply the one line an
  // entry occupies. When the payload misses its display contract the renderer
  // answers with its raw fallback instead — a heading, a notice and
  // pretty-printed JSON — which does not belong in a single-line cell. The
  // prepared kind is that judgement, per record rather than per tool, so an
  // unrecognized envelope takes the group's own compact fallback below.
  const displayKind = toolRegistry.prepare(item.toolName, {
    input: item.toolInput,
    result,
    status: item.status,
    isError: item.toolResult?.isError,
  }).kind;
  if (
    (kind === "read" || kind === "search") &&
    isComplete &&
    displayKind === "rich" &&
    // An interactive summary opens the content, which is not here yet.
    absentBodyIds(item).length === 0 &&
    toolRegistry.hasInteractiveSummary(item.toolName)
  ) {
    const summary = toolRegistry.renderInteractiveSummary(
      item.toolName,
      item.toolInput,
      result,
      isError,
      context,
    );
    if (summary != null) {
      return summary;
    }
  }

  if (isComplete && (kind === "search" || kind === "list")) {
    return getToolSummary(
      item.toolName,
      item.toolInput,
      item.toolResult,
      item.status,
      { projectPath },
    );
  }

  return getExploredEntryFallbackSummary(item, projectPath);
}

function projectedEntryRenderId(parent: ExplorationParent): string | undefined {
  return parent.entries.length === 1 ? parent.item.id : undefined;
}

function parentNeedsRawDetails(parent: ExplorationParent): boolean {
  return (
    parent.entries.length > 1 ||
    getExplorationKind(parent.item.toolName) === null
  );
}

export const ExploredToolGroup = memo(function ExploredToolGroup({
  id,
  projection,
  sessionProvider,
  staleNowMs,
}: Props) {
  const [expanded, setExpanded] = useRememberedDisclosureState(
    projection.disclosureOwnerId,
    "explored-group",
    true,
  );
  const [expandedParentIds, setExpandedParentIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const accessibilityId = useId();
  const { t } = useI18n();
  const sessionMetadata = useOptionalSessionMetadata();
  const projectPath = sessionMetadata?.files.projectPath ?? null;
  const staticAgeNowMsRef = useRef(Date.now());
  const items = projection.parents.map((parent) => parent.item);
  const timestampMs = getLatestRenderItemsTimestampMs(items);
  const hasTimestamp = timestampMs !== null;
  const isLatestVisibleTimestamp = hasTimestamp && staleNowMs !== undefined;
  const ageNowMs = isLatestVisibleTimestamp
    ? (staleNowMs ?? Date.now())
    : staticAgeNowMsRef.current;
  const showAgeByDefault =
    isLatestVisibleTimestamp &&
    ageNowMs !== null &&
    timestampMs !== null &&
    ageNowMs - timestampMs >= MESSAGE_STALE_THRESHOLD_MS;
  const isPending = projection.parents.some(
    (parent) => parent.item.status === "pending",
  );
  const title = isPending
    ? t("explorationTitlePending")
    : t("explorationTitleComplete");
  const entryCount = projection.entries.length;
  const countLabel = t(
    entryCount === 1 ? "explorationItemCountOne" : "explorationItemCountMany",
    { count: entryCount },
  );
  const toggleLabel = expanded
    ? t("explorationCollapse")
    : t("explorationExpand");
  const rawParents = projection.parents.filter(parentNeedsRawDetails);
  const exploredImages = useMemo(
    () => collectExploredImages(projection.parents),
    [projection.parents],
  );
  const absentIds = useMemo(
    () => projection.parents.flatMap((parent) => absentBodyIds(parent.item)),
    [projection.parents],
  );
  const bodyId = `${accessibilityId}-body`;
  const intrinsicHeight = estimateExplorationGroupHeightPx({
    detailRowCount: rawParents.length,
    entryCount,
    expanded,
  });
  const rowStyle: CSSProperties & {
    "--explored-group-intrinsic-height": string;
  } = {
    "--explored-group-intrinsic-height": `${intrinsicHeight}px`,
  };
  const toggleParentDetails = (parentId: string) => {
    setExpandedParentIds((current) => {
      const next = new Set(current);
      if (next.has(parentId)) {
        next.delete(parentId);
      } else {
        next.add(parentId);
      }
      return next;
    });
  };
  return (
    <div
      className={[
        itemStyles.messageRenderRow,
        "",
        hasTimestamp ? `${itemStyles["has-message-age"]}` : "",
        showAgeByDefault ? `${itemStyles["is-message-age-visible"]}` : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-message-render-row
      data-has-message-age={hasTimestamp || undefined}
      data-is-message-age-visible={showAgeByDefault || undefined}
      data-render-type="explored"
      data-render-id={id}
      style={rowStyle}
    >
      <div
        className={itemStyles.messageRenderContent}
        data-message-render-content
      >
        <div
          className={`${styles.exploredGroup} ${timelineStyles.timelineItem}`}
          data-explored-group
          data-timeline-item
        >
          <ButtonBase
            className={timelineStyles.timelineDotBtn}
            data-timeline-dot-btn
            onClick={() => setExpanded((value) => !value)}
            aria-label={toggleLabel}
            aria-controls={bodyId}
            aria-expanded={expanded}
            title={toggleLabel}
          />
          <ButtonBase
            className={styles.exploredGroupHeader}
            data-explored-group-header
            onClick={() => setExpanded((value) => !value)}
            aria-controls={bodyId}
            aria-expanded={expanded}
          >
            <span
              className={styles.exploredGroupTitle}
              data-explored-group-title
            >
              {title}
            </span>
            <span
              className={styles.exploredGroupCount}
              data-explored-group-count
            >
              {countLabel}
            </span>
            {expanded && <AbsentBodiesLoading messageIds={absentIds} />}
            <span
              className={rowsStyles.expandChevron}
              data-expand-chevron
              aria-hidden="true"
            >
              {expanded ? "▾" : "▸"}
            </span>
          </ButtonBase>
          {expanded && <AbsentBodiesFailure messageIds={absentIds} inGroup />}
          {expanded && (
            <div
              className={styles.exploredGroupBody}
              data-explored-group-body
              id={bodyId}
              role="list"
            >
              {projection.parents.flatMap((parent) =>
                parent.entries.map((entry) => (
                  <div
                    key={entry.id}
                    className={`${styles.exploredEntry} ${exploredStatusClasses[parent.item.status] ?? ""}`}
                    data-explored-entry
                    data-status-pending={
                      parent.item.status === "pending" || undefined
                    }
                    data-status-error={
                      parent.item.status === "error" || undefined
                    }
                    data-tool-status={parent.item.status}
                    data-render-id={projectedEntryRenderId(parent)}
                    data-exploration-entry-id={entry.id}
                    data-exploration-kind={entry.kind}
                    data-exploration-parent-id={entry.parentId}
                    data-render-type={parent.item.type}
                    role="listitem"
                  >
                    <span
                      className={styles.exploredEntryStatus}
                      data-explored-entry-status
                      aria-hidden="true"
                    >
                      {statusGlyph(parent.item.status)}
                    </span>
                    <span
                      className={styles.exploredEntryTool}
                      data-explored-entry-tool
                    >
                      {getExplorationEntryDisplayLabel(parent, entry)}
                    </span>
                    {/* A block container, not an inline one: a renderer that
                        crashes mid-render still answers with its raw
                        fallback block, and a block inside an inline box
                        paints outside the row instead of being clipped by
                        it. */}
                    <div
                      className={styles.exploredEntrySummary}
                      data-explored-entry-summary
                    >
                      {isCanonicalExplorationEntry(parent, entry)
                        ? renderEntrySummary(
                            parent.item,
                            sessionProvider,
                            projectPath,
                          )
                        : renderProjectedEntrySummary(
                            entry,
                            projectPath,
                            t,
                            absentBodyIds(parent.item).length > 0,
                          )}
                    </div>
                  </div>
                )),
              )}
              {rawParents.map((parent, parentIndex) => {
                const parentExpanded = expandedParentIds.has(parent.item.id);
                const detailsLabel = parentExpanded
                  ? t("explorationHideCommandDetails")
                  : t("explorationShowCommandDetails");
                const rawDetailsId = `${accessibilityId}-raw-${parentIndex}`;
                return (
                  <div
                    key={`details-${parent.item.id}`}
                    className={styles.exploredParentDetails}
                    data-explored-parent-details
                  >
                    <ButtonBase
                      className={styles.exploredParentDetailsToggle}
                      data-explored-parent-details-toggle
                      onClick={() => toggleParentDetails(parent.item.id)}
                      aria-controls={rawDetailsId}
                      aria-expanded={parentExpanded}
                    >
                      <span
                        className={rowsStyles.expandChevron}
                        data-expand-chevron
                        aria-hidden="true"
                      >
                        {parentExpanded ? "▾" : "▸"}
                      </span>
                      {detailsLabel}
                    </ButtonBase>
                    {parentExpanded && (
                      <div
                        className={styles.exploredParentRaw}
                        data-explored-parent-raw
                        id={rawDetailsId}
                      >
                        {absentBodyIds(parent.item).length > 0 ? (
                          <AbsentBodyRow item={parent.item} />
                        ) : (
                          <ToolCallRow
                            id={parent.item.id}
                            toolName={parent.item.toolName}
                            toolInput={parent.item.toolInput}
                            toolResult={parent.item.toolResult}
                            status={parent.item.status}
                            sessionProvider={sessionProvider}
                          />
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {/* Outside the entry list: that list is a short scrolling box, and
              thumbnails inside it would push every filename out of view. */}
          {expanded && exploredImages.length > 0 && (
            <ExploredImageStrip images={exploredImages} />
          )}
        </div>
      </div>
      <MessageAge timestampMs={timestampMs} nowMs={ageNowMs ?? Date.now()} />
    </div>
  );
});

type Translate = ReturnType<typeof useI18n>["t"];

/** An entry's path, which opens nothing until its command's body is here. */
function EntryPathLink({
  plain,
  ...link
}: ComponentProps<typeof SessionFilePathLink> & { plain: boolean }) {
  return plain ? link.displayPath : <SessionFilePathLink {...link} />;
}

function renderProjectedEntrySummary(
  entry: ExplorationEntry,
  projectPath: string | null | undefined,
  t: Translate,
  bodyIsAbsent: boolean,
) {
  if (entry.kind === "read") {
    const sourcePath = entry.absolutePath ?? entry.path ?? entry.name ?? "";
    const displaySource = entry.path ?? sourcePath;
    const displayPath = displaySource
      ? makeDisplayPath(displaySource, projectPath)
      : (entry.name ?? "file");
    const range =
      entry.startLine !== undefined && entry.endLine !== undefined
        ? t("explorationLineRange", {
            start: entry.startLine,
            end: entry.endLine,
          })
        : entry.startLine !== undefined
          ? t("explorationLine", { line: entry.startLine })
          : "";
    return (
      <span
        className={styles.exploredEntrySemanticSummary}
        data-explored-entry-semantic-summary
        title={[displayPath, range].filter(Boolean).join(" · ")}
      >
        <span className={styles.exploredEntryPath} data-explored-entry-path>
          <EntryPathLink
            plain={bodyIsAbsent}
            displayPath={displayPath}
            filePath={sourcePath}
            lineEnd={entry.endLine}
            lineNumber={entry.startLine}
            showLineSuffix={false}
          />
        </span>
        {range && (
          <span className={styles.exploredEntryRange} data-explored-entry-range>
            <EntryPathLink
              plain={bodyIsAbsent}
              displayPath={range}
              filePath={sourcePath}
              lineEnd={entry.endLine}
              lineNumber={entry.startLine}
              showCopyButton={false}
              showLineSuffix={false}
              viewMode="range"
            />
          </span>
        )}
      </span>
    );
  }

  if (entry.kind === "search") {
    const scope = entry.path ? makeDisplayPath(entry.path, projectPath) : "";
    return (
      <span
        className={styles.exploredEntrySemanticSummary}
        data-explored-entry-semantic-summary
        title={[entry.query, scope].filter(Boolean).join(" · ")}
      >
        <span className={styles.exploredEntryQuery} data-explored-entry-query>
          {entry.query}
        </span>
        {scope && (
          <span className={styles.exploredEntryScope} data-explored-entry-scope>
            <EntryPathLink
              plain={bodyIsAbsent}
              displayPath={scope}
              filePath={entry.path ?? scope}
              showCopyButton={false}
              showLineSuffix={false}
            />
          </span>
        )}
      </span>
    );
  }

  const path = entry.path ? makeDisplayPath(entry.path, projectPath) : ".";
  return (
    <span
      className={styles.exploredEntrySemanticSummary}
      data-explored-entry-semantic-summary
      title={path}
    >
      <span className={styles.exploredEntryPath} data-explored-entry-path>
        {path}
      </span>
    </span>
  );
}
