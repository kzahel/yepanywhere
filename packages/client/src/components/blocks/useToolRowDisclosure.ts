import type {
  ToolCallItem,
  ToolResultData,
} from "@yep-anywhere/shared/transcript/items";
import { parseShellToolOutput } from "@yep-anywhere/shared/transcript/shellToolOutput";
import {
  type Dispatch,
  type KeyboardEvent,
  type MouseEvent,
  type SetStateAction,
  useEffect,
  useMemo,
  useRef,
} from "react";
import { useRememberedDisclosureState } from "../../contexts/RememberedDisclosureStateContext";
import {
  type DeferredPreviewTypographyMetrics,
  estimatePreviewCharsPerLine,
  estimateWrappedLineCount,
} from "./toolRowPreviewMetrics";

interface PreviewMeasure {
  rowWidthPx: number | null;
  typography: DeferredPreviewTypographyMetrics;
  previewLineCount: number;
}

export type ToolRowDisclosure = ReturnType<typeof useToolRowDisclosure>;

/**
 * What a row can open and what is open. Rows with a collapsed preview or an
 * interactive summary are preview-first and never expand in place; their
 * disclosure button drives the preview, the summary outline or an inline
 * result instead.
 */
export function useToolRowDisclosure({
  id,
  toolName,
  rendererToolName,
  toolResult,
  status,
  measure,
  hasInteractiveSummary,
  mayHaveInteractiveSummary,
  hasCollapsedPreview,
  hasDeferredInteractiveShell,
  shouldHydrateRichContent,
  hydrateNow,
  summaryExpanded,
  setSummaryExpanded,
}: {
  id: string;
  toolName: string;
  rendererToolName: string;
  toolResult: ToolResultData | undefined;
  status: ToolCallItem["status"];
  measure: PreviewMeasure;
  hasInteractiveSummary: boolean;
  mayHaveInteractiveSummary: boolean;
  hasCollapsedPreview: boolean;
  /** The row still shows a placeholder for its preview or summary. */
  hasDeferredInteractiveShell: boolean;
  shouldHydrateRichContent: boolean;
  hydrateNow: () => void;
  summaryExpanded: boolean;
  setSummaryExpanded: Dispatch<SetStateAction<boolean>>;
}) {
  const hasPreviewToggle =
    hasCollapsedPreview &&
    (rendererToolName === "Bash" ||
      (rendererToolName === "Edit" && toolResult !== undefined));
  const [previewExpanded, setPreviewExpanded] = useRememberedDisclosureState(
    id,
    "rich-preview",
    true,
  );
  // Tools with collapsed preview or interactive summary don't expand
  const isNonExpandable =
    hasInteractiveSummary || hasCollapsedPreview || hasDeferredInteractiveShell;

  const shellOutputFitsPreview = useShellOutputFitsPreview(
    rendererToolName,
    status,
    toolResult,
    measure,
  );

  // Edit and TodoWrite tools are expanded by default
  const defaultExpanded =
    !isNonExpandable &&
    (toolName === "Edit" || toolName === "TodoWrite" || shellOutputFitsPreview);
  const [expanded, setExpanded, expandedInitiallyOverridden] =
    useRememberedDisclosureState(id, "tool-result", defaultExpanded);
  // A live poll completes after mount; expand it then, unless the user
  // has toggled the row themselves.
  const userToggledExpandRef = useRef(expandedInitiallyOverridden);
  useEffect(() => {
    if (shellOutputFitsPreview && !userToggledExpandRef.current) {
      setExpanded(true);
    }
  }, [setExpanded, shellOutputFitsPreview]);

  // Dot-expanded: inline full result for preview-first rows (starts collapsed).
  const [dotExpanded, setDotExpanded] = useRememberedDisclosureState(
    id,
    "inline-tool-result",
    false,
  );
  const shouldFocusExpandedTopRef = useRef(false);
  const canInlineExpandToolResult =
    isNonExpandable &&
    hasInteractiveSummary &&
    shouldHydrateRichContent &&
    rendererToolName === "Read";
  const hasSummaryDotToggle =
    rendererToolName === "Grep" && mayHaveInteractiveSummary;

  // Dot button: expandable rows + preview-first rows with an inline result.
  const showDotBtn =
    !isNonExpandable ||
    canInlineExpandToolResult ||
    hasPreviewToggle ||
    hasSummaryDotToggle;

  /** Flips a disclosure, asking for the row's top to be focused on opening. */
  const toggleFocusingTop = (setOpen: Dispatch<SetStateAction<boolean>>) => {
    setOpen((v) => {
      if (!v) {
        shouldFocusExpandedTopRef.current = true;
      }
      return !v;
    });
  };
  const togglePreview = () => toggleFocusingTop(setPreviewExpanded);
  const toggleInlineResult = () => toggleFocusingTop(setDotExpanded);
  const toggleResult = () => {
    userToggledExpandRef.current = true;
    toggleFocusingTop(setExpanded);
  };

  const handleDotClick = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    hydrateNow();
    if (hasPreviewToggle) {
      togglePreview();
    } else if (hasSummaryDotToggle) {
      setSummaryExpanded((current) => !current);
    } else if (!isNonExpandable) {
      toggleResult();
    } else if (canInlineExpandToolResult) {
      toggleInlineResult();
    }
  };

  // Header toggles dotExpanded for preview-first inline result rows.
  const previewFirstHeaderAction = hasDeferredInteractiveShell
    ? hydrateNow
    : hasPreviewToggle && shouldHydrateRichContent
      ? togglePreview
      : canInlineExpandToolResult
        ? toggleInlineResult
        : undefined;
  const headerHandlers = previewFirstHeaderAction
    ? previewFirstHeaderHandlers(previewFirstHeaderAction)
    : isNonExpandable
      ? undefined
      : expandableHeaderHandlers(() => {
          hydrateNow();
          toggleResult();
        });

  return {
    isNonExpandable,
    expanded,
    previewExpanded,
    dotExpanded,
    canInlineExpandToolResult,
    hasPreviewToggle,
    hasSummaryDotToggle,
    showDotBtn,
    dotState: describeDotState({
      isNonExpandable,
      expanded,
      hasPreviewToggle,
      previewExpanded,
      hasSummaryDotToggle,
      summaryExpanded,
      dotExpanded,
    }),
    handleDotClick,
    /** Absent when the header itself does nothing. */
    headerHandlers,
    collapsePreview: () => setPreviewExpanded(false),
    collapseInlineResult: () => setDotExpanded(false),
    collapseResult: () => {
      userToggledExpandRef.current = true;
      setExpanded(false);
    },
    shouldFocusExpandedTopRef,
  };
}

// A shell poll whose whole output fits the output-preview-lines budget
// reads inline without a click; the row stays collapsible. The budget
// counts wrapped visual lines, not newlines: a single mega-line (a JSON
// blob, a progress-bar dump) would otherwise pass a newline count and
// flood the timeline.
function useShellOutputFitsPreview(
  rendererToolName: string,
  status: ToolCallItem["status"],
  toolResult: ToolResultData | undefined,
  { rowWidthPx, typography, previewLineCount }: PreviewMeasure,
): boolean {
  const isShellSessionTool = rendererToolName === "WriteStdin";
  return useMemo(() => {
    if (!isShellSessionTool || status !== "complete" || toolResult?.isError) {
      return false;
    }
    const output = parseShellToolOutput(
      typeof toolResult?.content === "string" ? toolResult.content : "",
    ).output.trim();
    if (output.length === 0) {
      return false;
    }
    const charsPerLine = estimatePreviewCharsPerLine(rowWidthPx, typography);
    return estimateWrappedLineCount(output, charsPerLine) <= previewLineCount;
  }, [
    isShellSessionTool,
    status,
    toolResult,
    previewLineCount,
    rowWidthPx,
    typography,
  ]);
}

interface HeaderHandlers {
  onClick: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
}

function previewFirstHeaderHandlers(activate: () => void): HeaderHandlers {
  return {
    onClick: activate,
    onKeyDown: (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    },
  };
}

/** An expandable header answers Enter only and leaves the event alone. */
function expandableHeaderHandlers(toggle: () => void): HeaderHandlers {
  return {
    onClick: toggle,
    onKeyDown: (e) => {
      if (e.key === "Enter") {
        toggle();
      }
    },
  };
}

/** The label and open state of the one disclosure the dot button drives. */
function describeDotState(row: {
  isNonExpandable: boolean;
  expanded: boolean;
  hasPreviewToggle: boolean;
  previewExpanded: boolean;
  hasSummaryDotToggle: boolean;
  summaryExpanded: boolean;
  dotExpanded: boolean;
}): { label: string; expanded: boolean } {
  if (!row.isNonExpandable) {
    return {
      label: row.expanded ? "Collapse" : "Expand",
      expanded: row.expanded,
    };
  }
  if (row.hasPreviewToggle) {
    return {
      label: row.previewExpanded ? "Collapse preview" : "Expand preview",
      expanded: row.previewExpanded,
    };
  }
  if (row.hasSummaryDotToggle) {
    return {
      label: row.summaryExpanded ? "Collapse summary" : "Expand summary",
      expanded: row.summaryExpanded,
    };
  }
  return {
    label: row.dotExpanded ? "Collapse inline view" : "Expand inline view",
    expanded: row.dotExpanded,
  };
}
