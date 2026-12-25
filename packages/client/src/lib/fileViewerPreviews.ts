import type { FileContentResponse } from "@yep-anywhere/shared";
import { isHtmlLikeFile } from "./fileViewerContent";
import type { FileViewPresentation } from "./fileViewerTypes";
import { isMarkdownLikeFile } from "./markdownFiles";

/** Which rendered views a loaded text file has besides its source. */
export function fileViewerPreviews(
  filePath: string,
  fileData: FileContentResponse | null,
  renderedMarkdownHtml: string | null,
) {
  if (fileData?.content === undefined) {
    return { hasMarkdownPreview: false, hasHtmlPreview: false };
  }
  return {
    hasMarkdownPreview: isMarkdownLikeFile(filePath) && !!renderedMarkdownHtml,
    hasHtmlPreview: isHtmlLikeFile(filePath, fileData.metadata.mimeType),
  };
}

/** Whether a newly loaded file starts on its preview. */
export function opensAsPreview(
  filePath: string,
  data: FileContentResponse,
  initialPresentation: FileViewPresentation | undefined,
): boolean {
  if (initialPresentation && initialPresentation !== "preview") return false;
  return (
    (isMarkdownLikeFile(filePath) && Boolean(data.renderedMarkdownHtml)) ||
    (data.content !== undefined &&
      isHtmlLikeFile(filePath, data.metadata.mimeType))
  );
}
