import type { ToolResultData } from "@yep-anywhere/shared/transcript/items";
import type { WorkflowAnnotation } from "@yep-anywhere/shared/transcript/workflowTags";
import { type ReactNode, useMemo } from "react";
import { toolRegistry } from "../renderers/tools";
import type { PreparedToolDisplay } from "../renderers/tools/defineTool";
import type { RenderContext } from "../renderers/types";
import { ToolOutputNotice } from "../ToolOutputNotice";
import { WorkflowOutput } from "../WorkflowOutput";
import { getToolOutputNotice } from "./ToolRowExpandedContent";

/**
 * The rich content a row shows without being expanded: the interactive summary
 * in its header and the collapsed preview below it. Both stay null until the
 * row hydrates.
 */
export function useToolRowPreviewContent({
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
}: {
  toolName: string;
  toolResult: ToolResultData | undefined;
  workflow: WorkflowAnnotation | undefined;
  originalOutput: unknown;
  prepared: PreparedToolDisplay;
  renderContext: RenderContext;
  interactiveSummaryContext: RenderContext;
  canRenderInteractiveSummary: boolean;
  suppressCollapsedPreview: boolean;
  shouldHydrateRichContent: boolean;
}) {
  const interactiveSummaryContent = useMemo(() => {
    if (
      !canRenderInteractiveSummary ||
      !toolRegistry.hasInteractiveSummary(toolName) ||
      !shouldHydrateRichContent
    ) {
      return null;
    }
    return prepared.renderInteractiveSummary(interactiveSummaryContext);
  }, [
    toolName,
    interactiveSummaryContext,
    prepared,
    shouldHydrateRichContent,
    canRenderInteractiveSummary,
  ]);

  const collapsedPreviewContent = useMemo(() => {
    if (
      suppressCollapsedPreview ||
      (prepared.kind !== "partial" &&
        !toolRegistry.hasCollapsedPreview(toolName) &&
        !workflow?.view) ||
      !shouldHydrateRichContent
    ) {
      return null;
    }
    if (
      workflow?.view &&
      toolResult &&
      (workflow.markers.length > 0 || workflow.view === "matching-lines")
    ) {
      return (
        <WorkflowOutput
          text={workflow.outputText ?? toolResult.content}
          workflow={workflow}
          original={
            <pre>
              {typeof originalOutput === "string"
                ? originalOutput
                : JSON.stringify(originalOutput, null, 2)}
            </pre>
          }
        />
      );
    }
    const notice = getToolOutputNotice(toolResult);
    return notice ? (
      <ToolOutputNotice notice={notice} />
    ) : (
      prepared.renderCollapsedPreview(renderContext)
    );
  }, [
    toolName,
    suppressCollapsedPreview,
    workflow,
    originalOutput,
    toolResult,
    renderContext,
    prepared,
    shouldHydrateRichContent,
  ]);

  return {
    interactiveSummaryContent,
    hasInteractiveSummary: hasRenderedContent(interactiveSummaryContent),
    collapsedPreviewContent,
    hasCollapsedPreview: hasRenderedContent(collapsedPreviewContent),
  };
}

function hasRenderedContent(content: ReactNode): boolean {
  return content !== null && content !== undefined && content !== false;
}
