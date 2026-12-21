import readStyles from "./ReadRenderer.module.css";
import { toolDisplayContracts } from "./toolDisplayContracts";
import { defineTool } from "./defineTool";
import { getPathBasename, makeDisplayPath } from "../../../lib/text";
import { transcriptToolImageId } from "../../../lib/sessionTranscriptMedia";
import type { RenderContext } from "../types";
import { TranscriptPathMediaRef } from "../../TranscriptPathMediaRef";

function viewImageRef(path: string, context: RenderContext) {
  return (
    <TranscriptPathMediaRef
      path={path}
      projectPath={context.projectPath}
      galleryId={
        context.toolUseId ? transcriptToolImageId(context.toolUseId) : undefined
      }
    />
  );
}

function viewImageResult(path: string, context: RenderContext) {
  return (
    <div className={readStyles.readImageResult} data-read-image-result>
      {viewImageRef(path, context)}
    </div>
  );
}

export const viewImageRenderer = defineTool(toolDisplayContracts.ViewImage, {
  tool: "ViewImage",
  displayName: "View Image",

  renderToolUse(input, context) {
    return viewImageResult(input.path, context);
  },

  renderToolResult(_result, _isError, context, input) {
    return input ? viewImageResult(input.path, context) : null;
  },

  getUseSummary(input, context) {
    return getPathBasename(
      makeDisplayPath(input?.path ?? "", context?.projectPath),
    );
  },

  getResultSummary(_result, isError) {
    return isError ? "Error" : "Image loaded";
  },

  renderInteractiveSummary(input, _result, _isError, context) {
    return viewImageRef(input.path, context);
  },
});
