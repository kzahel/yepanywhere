import { toolRowStatusClasses } from "./toolRowStatusClasses";
import { getBashExitCode } from "./bashExitCode";
import {
  estimateDeferredPreviewHeightPx,
  useDeferredPreviewTypographyMetrics,
  isBashLikeToolName,
  canDeferRichToolRow,
  isRecord,
} from "./toolRowPreviewMetrics";
import timelineStyles from "../TranscriptTimeline.module.css";
import toolLabelStyles from "../ToolLabel.module.css";
import type { PreparedToolDisplay } from "../renderers/tools/defineTool";
import { RawToolDisplay, ToolDisplayBoundary } from "./ToolDisplayBoundary";
import { useI18n } from "../../i18n";
import {
  type CSSProperties,
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRememberedDisclosureState } from "../../contexts/RememberedDisclosureStateContext";
import { useOptionalSessionMetadata } from "../../contexts/SessionMetadataContext";
import { useOutputToolPreviewLineCount } from "../../hooks/useOutputAppearance";
import { useStableToolPreviewRendering } from "../../hooks/useStableToolPreviewRendering";
import { useTooltipMode } from "../../hooks/useTooltipAppearance";
import { useSchemaValidationContext } from "../../contexts/SchemaValidationContext";
import { PREDICTIVE_SCROLL_ROOT_MARGIN } from "../../lib/predictiveScroll";
import { useToolOutputPreview } from "../../lib/toolOutputPreviews";
import { validateToolResult } from "../../lib/validateToolResult";
import type {
  ToolCallItem,
  ToolResultData,
} from "@yep-anywhere/shared/transcript/items";
import { observeViewportActivityAnimation } from "../../lib/viewportActivityAnimation";
import {
  getToolResultImageSourcePath,
  ToolResultMediaRows,
} from "./ToolResultMediaRows";
import { toolRegistry } from "../renderers/tools";
import { shellPollOutcome } from "../renderers/tools/shellPollOutcome";
import type { RenderContext } from "../renderers/types";
import { getToolSummary } from "../tools/summaries";
import type { WorkflowAnnotation } from "@yep-anywhere/shared/transcript/workflowTags";
import { ToolCommentaryBoundary } from "../ToolCommentaryBoundary";
import styles from "./ToolCallRow.module.css";
import type { McpAppToolCall } from "@yep-anywhere/shared";
import { McpAppToolCard } from "../McpAppToolCard";
import {
  getNoOutputBashResult,
  shouldSuppressBashCollapsedPreview,
} from "./noOutputBashResult";
import {
  ToolResultExpanded,
  ToolRowCollapseStrip,
  ToolRowExpandedBody,
} from "./ToolRowExpandedContent";
import { ToolRowHeader } from "./ToolRowHeader";
import { useBashCommandTarget } from "./useBashCommandTarget";
import { useToolRowDisclosure } from "./useToolRowDisclosure";
import { useToolRowPreviewContent } from "./useToolRowPreviewContent";
import { useCommandTooltips, useToolNameTooltip } from "./useToolRowTooltips";

interface Props {
  id: string;
  toolName: string;
  toolInput: unknown;
  toolResult?: ToolResultData;
  workflow?: WorkflowAnnotation;
  status: ToolCallItem["status"];
  sessionProvider?: string;
  /** Tool-call start (first source-message time) — a command's start. */
  startTimestampMs?: number | null;
  /** Result arrival time; null while pending or when no result message. */
  resultTimestampMs?: number | null;
  /** The MCP App view the called tool declared. */
  mcpApp?: McpAppToolCall;
}

type DeferredPreviewStyle = CSSProperties & {
  "--tool-row-deferred-preview-height"?: string;
};

function findNearestScrollContainer(element: HTMLElement): HTMLElement | null {
  let scrollEl = element.parentElement;
  while (scrollEl) {
    const { overflowY } = window.getComputedStyle(scrollEl);
    if (overflowY === "auto" || overflowY === "scroll") {
      return scrollEl;
    }
    scrollEl = scrollEl.parentElement;
  }
  return null;
}

function scrollExpandedToolTopIntoView(row: HTMLElement | null) {
  if (!row) {
    return;
  }

  const scrollEl = findNearestScrollContainer(row);
  if (!scrollEl) {
    return;
  }

  const scrollRect = scrollEl.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const nextTop = Math.max(
    0,
    scrollEl.scrollTop + rowRect.top - scrollRect.top - 12,
  );
  scrollEl.scrollTop = nextTop;
  scrollEl.dispatchEvent(new Event("scroll"));
}

function queueExpandedToolTopFocus(rowRef: RefObject<HTMLDivElement | null>) {
  const focusTop = () => scrollExpandedToolTopIntoView(rowRef.current);
  focusTop();
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(focusTop);
  }
  window.setTimeout(focusTop, 80);
}

function useNearViewportHydration(
  status: ToolCallItem["status"],
  deferRichContent: boolean,
): {
  rowRef: RefObject<HTMLDivElement | null>;
  shouldHydrate: boolean;
  hydrateNow: () => void;
  rowWidthPx: number | null;
} {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [rowWidthPx, setRowWidthPx] = useState<number | null>(null);
  const [shouldHydrate, setShouldHydrate] = useState(
    () =>
      !canDeferRichToolRow(status, deferRichContent) ||
      typeof window === "undefined" ||
      typeof IntersectionObserver === "undefined",
  );

  useEffect(() => {
    if (!canDeferRichToolRow(status, deferRichContent)) {
      setShouldHydrate(true);
      return;
    }
    if (typeof IntersectionObserver === "undefined") {
      setShouldHydrate(true);
      return;
    }
    setShouldHydrate(false);
  }, [status, deferRichContent]);

  useLayoutEffect(() => {
    if (shouldHydrate || !canDeferRichToolRow(status, deferRichContent)) {
      return;
    }
    const node = rowRef.current;
    if (!node) {
      return;
    }
    const width = Math.round(node.getBoundingClientRect().width);
    if (width > 0) {
      setRowWidthPx((current) => (current === width ? current : width));
    }
  }, [shouldHydrate, status, deferRichContent]);

  useEffect(() => {
    if (shouldHydrate || !canDeferRichToolRow(status, deferRichContent)) {
      return;
    }

    const node = rowRef.current;
    if (!node) {
      setShouldHydrate(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setShouldHydrate(true);
          observer.disconnect();
        }
      },
      { root: null, rootMargin: PREDICTIVE_SCROLL_ROOT_MARGIN },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [shouldHydrate, status, deferRichContent]);

  return {
    rowRef,
    shouldHydrate,
    hydrateNow: () => setShouldHydrate(true),
    rowWidthPx,
  };
}

export const ToolCallRow = memo(function ToolCallRow(rowProps: Props) {
  const props = useLiveOutputPreview(rowProps);
  const originalOutput =
    props.toolResult?.structured ?? props.toolResult?.content;
  return (
    <ToolDisplayBoundary {...props} toolResult={originalOutput}>
      <ToolCommentaryBoundary {...props}>
        {(toolInput, toolResult, workflow) => (
          <PreparedToolCallRow
            {...props}
            toolInput={toolInput}
            toolResult={toolResult}
            workflow={workflow}
            originalOutput={originalOutput}
          />
        )}
      </ToolCommentaryBoundary>
    </ToolDisplayBoundary>
  );
});

/**
 * A pending shell call shows its live output through the same
 * `_previewResult` input field providers that stream partial results set
 * themselves: a Claude call's from the preview store, a Codex call's from the
 * streaming result it holds while it runs.
 */
function useLiveOutputPreview(props: Props): Props {
  const pendingShell =
    props.status === "pending" &&
    isBashLikeToolName(props.toolName) &&
    isRecord(props.toolInput);
  const storedPreview = useToolOutputPreview(
    pendingShell ? props.id : undefined,
  );
  const preview =
    storedPreview ??
    (pendingShell && typeof props.toolResult?.content === "string"
      ? props.toolResult.content
      : undefined);
  return useMemo(
    () =>
      preview === undefined || !isRecord(props.toolInput)
        ? props
        : {
            ...props,
            toolInput: {
              ...props.toolInput,
              _previewResult: {
                stdout: preview,
                stderr: "",
                interrupted: false,
                isImage: false,
              },
            },
          },
    [props, preview],
  );
}

function PreparedToolCallRow(props: Props & { originalOutput?: unknown }) {
  const { t } = useI18n();
  const output = props.toolResult?.structured ?? props.toolResult?.content;
  const prepared = useMemo(
    () =>
      toolRegistry.prepare(props.toolName, {
        input: props.toolInput,
        result: output,
        status: props.status,
        isError: props.toolResult?.isError,
      }),
    [
      props.toolName,
      props.toolInput,
      output,
      props.status,
      props.toolResult?.isError,
    ],
  );
  const metadata = toolRegistry.metadata(props.toolName);
  const { enabled, reportValidationError } = useSchemaValidationContext();
  useEffect(() => {
    if (prepared.kind !== "raw" || !enabled || !props.toolResult?.structured)
      return;
    const validation = validateToolResult(
      metadata.tool,
      props.toolResult.structured,
    );
    if (!validation.valid && validation.errors)
      reportValidationError(metadata.tool, validation.errors);
  }, [
    prepared.kind,
    enabled,
    props.toolResult?.structured,
    metadata.tool,
    reportValidationError,
  ]);
  // Stored media has its own validated server contract and presentation.
  // Eligibility for an unrelated text preview must not hide those assets.
  if (props.toolResult?.media?.length) {
    return (
      <ToolResultMediaRows
        displayName={prepared.getDisplayName()}
        media={props.toolResult.media}
        sourcePath={getToolResultImageSourcePath(
          props.toolName,
          props.toolInput,
          props.toolResult.media.length,
        )}
        status={props.status}
      />
    );
  }
  if (prepared.kind === "raw" && metadata.registered)
    return <RawToolDisplay {...props} toolResult={output} />;
  const waitingTarget = getWaitingTarget(metadata.tool, props, output);
  if (waitingTarget) {
    return (
      <div
        className={`${styles.toolRow} ${timelineStyles.timelineItem} ${styles.waitingRow}`}
        data-tool-row
        data-timeline-item
      >
        <div
          className={`${styles.toolRowHeader} ${styles.waitingHeader}`}
          data-tool-row-header
        >
          <span className={toolLabelStyles.toolName} data-tool-name>
            {t("toolShellPollWaitingLabel")}
          </span>
          <span className={styles.waitingSummary}>
            {t("toolShellPollWaitingSummary", { target: waitingTarget })}
          </span>
        </div>
      </div>
    );
  }
  return <ToolCallRowContent {...props} prepared={prepared} />;
}

/**
 * The wait target when this call's result is the one informational wait
 * outcome. Which calls can hold a poll is this row's question; what the
 * result means belongs to the shell renderer's `shellPollOutcome`.
 */
function getWaitingTarget(
  tool: string,
  props: Props,
  result: unknown,
): string | undefined {
  if (
    (tool !== "Bash" && tool !== "WriteStdin") ||
    (props.status !== "complete" && props.status !== "error") ||
    props.workflow ||
    (isRecord(props.toolInput) &&
      (props.toolInput.chars || props.toolInput.linked_file_path))
  )
    return undefined;
  const outcome = shellPollOutcome(
    result,
    props.status === "error",
    props.toolResult?.content,
  );
  return outcome?.kind === "waiting" ? outcome.target : undefined;
}

const ToolCallRowContent = memo(function ToolCallRowContent({
  id,
  toolName,
  toolInput,
  toolResult,
  workflow,
  status,
  sessionProvider,
  startTimestampMs,
  resultTimestampMs,
  originalOutput,
  prepared,
  mcpApp,
}: Props & { originalOutput?: unknown; prepared: PreparedToolDisplay }) {
  const [summaryExpanded, setSummaryExpanded] = useRememberedDisclosureState(
    id,
    "interactive-summary",
    false,
  );
  const [bashCommandExpanded, setBashCommandExpanded] =
    useRememberedDisclosureState(id, "bash-command", false);
  const { enabled: schemaValidationEnabled, reportValidationError } =
    useSchemaValidationContext();
  const sessionMetadata = useOptionalSessionMetadata();
  const outputToolPreviewLineCount = useOutputToolPreviewLineCount();
  const deferredPreviewTypography = useDeferredPreviewTypographyMetrics();
  const tooltipMode = useTooltipMode();
  const toggleSummaryExpanded = useCallback(() => {
    setSummaryExpanded((current) => !current);
  }, [setSummaryExpanded]);

  // Create a minimal render context for tool renderers
  const renderContext: RenderContext = useMemo(
    () => ({
      isStreaming: status === "pending",
      theme: "dark",
      toolUseId: id,
      provider: sessionProvider,
      projectPath: sessionMetadata?.files.projectPath ?? null,
      projectPathLinks: toolResult?.projectPathLinks,
    }),
    [
      status,
      id,
      sessionProvider,
      sessionMetadata?.files.projectPath,
      toolResult?.projectPathLinks,
    ],
  );
  const interactiveSummaryContext: RenderContext = useMemo(
    () => ({
      ...renderContext,
      summaryExpanded,
      toggleSummaryExpanded,
    }),
    [renderContext, summaryExpanded, toggleSummaryExpanded],
  );

  // Get structured result for interactive summary
  const structuredResult = toolResult?.structured ?? toolResult?.content;
  const { stableToolPreviewRendering } = useStableToolPreviewRendering();
  const {
    rowRef,
    shouldHydrate: shouldHydrateRichContent,
    hydrateNow,
    rowWidthPx,
  } = useNearViewportHydration(status, !stableToolPreviewRendering);
  useEffect(() => {
    if (status !== "pending" || !rowRef.current) return;
    return observeViewportActivityAnimation(rowRef.current);
  }, [rowRef, status]);

  // Check if this tool renders inline (bypasses entire tool-row structure)
  const hasInlineRenderer = toolRegistry.hasInlineRenderer(toolName);
  const noOutputBashResult = getNoOutputBashResult(
    toolName,
    structuredResult,
    toolResult?.content,
    status,
  );
  const suppressCollapsedPreview = shouldSuppressBashCollapsedPreview(
    toolName,
    toolInput,
    structuredResult,
    status,
    noOutputBashResult !== null,
  );
  const rendererToolName = toolRegistry.metadata(toolName).tool;
  useEffect(() => {
    if (
      !schemaValidationEnabled ||
      shouldHydrateRichContent ||
      !structuredResult ||
      (rendererToolName === "Bash" && typeof structuredResult !== "object")
    ) {
      return;
    }
    const validation = validateToolResult(rendererToolName, structuredResult);
    if (!validation.valid && validation.errors) {
      reportValidationError(rendererToolName, validation.errors);
    }
  }, [
    rendererToolName,
    reportValidationError,
    schemaValidationEnabled,
    shouldHydrateRichContent,
    structuredResult,
  ]);
  const mayHaveCollapsedPreview =
    (prepared.kind === "partial" ||
      toolRegistry.hasCollapsedPreview(toolName)) &&
    !suppressCollapsedPreview;
  const isBashTool = rendererToolName === "Bash";
  const bashExitCode = isBashTool
    ? getBashExitCode(structuredResult, toolResult?.content, status === "error")
    : undefined;
  const timing = {
    toolInput,
    structuredResult,
    status,
    startTimestampMs,
    resultTimestampMs,
  };
  const handleToolNamePointerEnter = useToolNameTooltip({
    isBashTool,
    timing,
    tooltipMode,
  });
  const canRenderInteractiveSummary =
    status === "complete" ||
    (status === "error" && rendererToolName === "WriteStdin") ||
    (status === "pending" && toolRegistry.summarizesPendingCall(toolName));
  const mayHaveInteractiveSummary =
    canRenderInteractiveSummary && toolRegistry.hasInteractiveSummary(toolName);
  const deferredPreviewHeightPx = useMemo(
    () =>
      estimateDeferredPreviewHeightPx({
        toolName,
        toolInput,
        result: structuredResult,
        status,
        rowWidthPx,
        typography: deferredPreviewTypography,
        previewLineCount: outputToolPreviewLineCount,
      }),
    [
      toolName,
      toolInput,
      structuredResult,
      status,
      rowWidthPx,
      deferredPreviewTypography,
      outputToolPreviewLineCount,
    ],
  );

  const {
    interactiveSummaryContent,
    hasInteractiveSummary,
    collapsedPreviewContent,
    hasCollapsedPreview,
  } = useToolRowPreviewContent({
    toolName,
    toolResult,
    workflow,
    originalOutput,
    prepared,
    renderContext,
    interactiveSummaryContext,
    canRenderInteractiveSummary,
    suppressCollapsedPreview,
    shouldHydrateRichContent,
  });
  const hasDeferredPreviewShell =
    !shouldHydrateRichContent &&
    mayHaveCollapsedPreview &&
    deferredPreviewHeightPx !== null;
  const hasDeferredInteractiveShell =
    !shouldHydrateRichContent &&
    (mayHaveCollapsedPreview || mayHaveInteractiveSummary);
  const disclosure = useToolRowDisclosure({
    id,
    toolName,
    rendererToolName,
    toolResult,
    status,
    measure: {
      rowWidthPx,
      typography: deferredPreviewTypography,
      previewLineCount: outputToolPreviewLineCount,
    },
    hasInteractiveSummary,
    mayHaveInteractiveSummary,
    hasCollapsedPreview,
    hasDeferredInteractiveShell,
    shouldHydrateRichContent,
    hydrateNow,
    summaryExpanded,
    setSummaryExpanded,
  });
  const {
    isNonExpandable,
    expanded,
    previewExpanded,
    dotExpanded,
    shouldFocusExpandedTopRef,
  } = disclosure;

  const summary = useMemo(() => {
    return getToolSummary(
      toolName,
      toolInput,
      toolResult,
      status,
      {
        projectPath: sessionMetadata?.files.projectPath ?? null,
      },
      prepared,
    );
  }, [
    toolName,
    toolInput,
    toolResult,
    status,
    sessionMetadata?.files.projectPath,
    prepared,
  ]);
  const command = useBashCommandTarget({
    toolInput,
    isBashTool,
    hasNoOutputResult: noOutputBashResult !== null,
    previewLineCount: outputToolPreviewLineCount,
    bashCommandExpanded,
    setBashCommandExpanded,
  });
  const tooltips = useCommandTooltips({
    isBashTool,
    headerCommand: command.headerCommand,
    commandHasHiddenPreviewContent: command.commandHasHiddenPreviewContent,
    outputToolPreviewLineCount,
    timing,
    tooltipMode,
  });

  useLayoutEffect(() => {
    if (
      !shouldFocusExpandedTopRef.current ||
      (!expanded && !dotExpanded && !previewExpanded)
    ) {
      return;
    }
    shouldFocusExpandedTopRef.current = false;
    queueExpandedToolTopFocus(rowRef);
  }, [
    previewExpanded,
    expanded,
    dotExpanded,
    rowRef,
    shouldFocusExpandedTopRef,
  ]);

  // Inline renderers bypass the entire tool-row structure
  if (hasInlineRenderer) {
    return (
      <div
        className={timelineStyles.timelineItem}
        data-tool-inline
        data-timeline-item
      >
        {prepared.renderInline(renderContext)}
      </div>
    );
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: pointer/focus events only hydrate deferred rich content
    <div
      ref={rowRef}
      onPointerEnter={hydrateNow}
      onFocus={hydrateNow}
      className={`${styles.toolRow} ${timelineStyles.timelineItem} ${expanded ? `${styles.expanded}` : ""} ${toolRowStatusClasses[status] ?? ""} ${isNonExpandable ? `${styles.interactive}` : ""} ${isBashTool ? styles.ranToolRow : ""}`}
      data-tool-row
      data-timeline-item
      data-expanded={expanded || undefined}
      data-interactive={isNonExpandable || undefined}
      data-ran-tool-row={isBashTool || undefined}
      data-tool-status={status}
    >
      <ToolRowHeader
        toolName={toolName}
        status={status}
        prepared={prepared}
        summary={summary}
        interactiveSummaryContent={interactiveSummaryContent}
        showInteractiveSummary={
          hasInteractiveSummary && canRenderInteractiveSummary
        }
        noOutputBashResult={noOutputBashResult}
        bashExitCode={bashExitCode}
        disclosure={disclosure}
        command={command}
        tooltips={tooltips}
        tooltipMode={tooltipMode}
        onToolNamePointerEnter={handleToolNamePointerEnter}
      />

      {/* Collapsed preview - shown when tool supports it (non-expandable) */}
      {hasCollapsedPreview && previewExpanded && (
        <div
          className={styles.toolRowCollapsedPreview}
          data-tool-row-collapsed-preview
          onPointerEnter={tooltips.handleOutputPreviewPointerEnter}
        >
          {disclosure.hasPreviewToggle && (
            <ToolRowCollapseStrip
              onCollapse={disclosure.collapsePreview}
              ariaLabel="Collapse preview from left gutter"
            />
          )}
          {collapsedPreviewContent}
        </div>
      )}
      {hasDeferredPreviewShell && (
        <div
          className={`${styles.toolRowCollapsedPreview} ${styles.toolRowDeferredPreview}`}
          data-tool-row-collapsed-preview
          data-tool-row-deferred-preview
          style={
            {
              "--tool-row-deferred-preview-height": `${deferredPreviewHeightPx}px`,
            } as DeferredPreviewStyle
          }
          aria-hidden="true"
        >
          <div
            className={styles.toolRowDeferredPreviewBox}
            data-tool-row-deferred-preview-box
          />
        </div>
      )}

      {dotExpanded && disclosure.canInlineExpandToolResult && (
        <div className={styles.toolRowContent} data-tool-row-content>
          <ToolRowCollapseStrip onCollapse={disclosure.collapseInlineResult} />
          <ToolResultExpanded
            prepared={prepared}
            toolResult={toolResult}
            context={renderContext}
          />
        </div>
      )}

      {expanded && !isNonExpandable && (
        <div className={styles.toolRowContent} data-tool-row-content>
          <ToolRowCollapseStrip onCollapse={disclosure.collapseResult} />
          <ToolRowExpandedBody
            status={status}
            toolResult={toolResult}
            prepared={prepared}
            context={renderContext}
            noOutputCommand={
              noOutputBashResult && isBashTool
                ? command.headerCommand
                : undefined
            }
          />
        </div>
      )}

      {mcpApp && (
        <McpAppToolCard
          mcpApp={mcpApp}
          callId={id}
          toolInput={toolInput}
          toolResult={toolResult}
          status={status}
        />
      )}
    </div>
  );
});
export {
  DEFERRED_PREVIEW_HEIGHT,
  estimateDeferredPreviewHeightPx,
} from "./toolRowPreviewMetrics";
