import type { FileContentResponse } from "@yep-anywhere/shared";
import type { CSSProperties, ReactNode } from "react";
import { useI18n } from "../i18n";
import {
  getContentStartLine,
  getContentWindowLabel,
} from "../lib/fileViewerContent";
import {
  prepareShikiHtml,
  splitHighlightedSourceAfterLine,
} from "../lib/shikiHtml";
import { ReviewCommentSplitLayout } from "../pages/ReviewCommentSplitLayout";
import viewerStyles from "./FileViewer.module.css";

/** Lines the unhighlighted fallback renders; matches server highlighting. */
const PLAIN_RENDER_MAX_LINES = 10_000;

/** A text file's source: highlighted by the server, or plain numbered lines. */
export function FileViewerSourceText({
  fileData,
  contentLines,
  highlightedHtml,
  highlightedPart,
  language,
  sourceStyle,
  effectiveLineNumber,
  effectiveLineEnd,
  setHighlightedLineRef,
  commentEditor,
  splitCommentAfterLine,
}: {
  fileData: FileContentResponse;
  contentLines: string[];
  highlightedHtml: string | undefined;
  /** Draws all or part of `highlightedHtml` with the viewer's link handling. */
  highlightedPart: (html: string, source?: string) => ReactNode;
  language: string;
  sourceStyle: CSSProperties;
  effectiveLineNumber: number | undefined;
  effectiveLineEnd: number | undefined;
  /** Receives the plain view's target line, which the viewer scrolls to. */
  setHighlightedLineRef: (element: HTMLElement | null) => void;
  commentEditor: ReactNode | null;
  /** The line the comment editor opens after, when it splits the source. */
  splitCommentAfterLine: number | undefined;
}) {
  const { t } = useI18n();

  // Server-rendered syntax highlighting (preferred)
  if (highlightedHtml) {
    const contentWindowLabel = getContentWindowLabel(fileData);
    // Offsets are carried before splitting, since they count from the
    // start of the whole file.
    const commentSplit =
      splitCommentAfterLine !== undefined
        ? splitHighlightedSourceAfterLine(
            prepareShikiHtml(highlightedHtml, fileData.content),
            splitCommentAfterLine,
          )
        : null;
    return (
      <div
        className={`${viewerStyles.fileViewerCode} ${viewerStyles.fileViewerCodeHighlighted}`}
        data-file-viewer-code
        data-file-viewer-code-highlighted
        data-language={fileData.highlightedLanguage ?? language}
        style={sourceStyle}
      >
        {/* Source content carries project-path links too, so it needs the
            same interception the Markdown preview has — otherwise a path
            inside a JSON manifest would navigate away from the viewer
            instead of opening beside it. */}
        {commentSplit && commentEditor ? (
          <ReviewCommentSplitLayout
            before={highlightedPart(commentSplit.before)}
            editor={commentEditor}
            after={highlightedPart(commentSplit.after)}
          />
        ) : (
          highlightedPart(highlightedHtml, fileData.content)
        )}
        {fileData.highlightedTruncated && (
          <div
            className={viewerStyles.fileViewerTruncated}
            data-file-viewer-truncated
          >
            {t("fileViewerHighlightTruncated" as never)}
          </div>
        )}
        {contentWindowLabel && (
          <div
            className={viewerStyles.fileViewerTruncated}
            data-file-viewer-truncated
          >
            {contentWindowLabel}
          </div>
        )}
      </div>
    );
  }

  // Fallback: plain code (no syntax highlighting available). A large file
  // renders only its leading lines, as server highlighting does.
  const lines =
    contentLines.length > PLAIN_RENDER_MAX_LINES
      ? contentLines.slice(0, PLAIN_RENDER_MAX_LINES)
      : contentLines;
  const contentStartLine = getContentStartLine(fileData);
  const highlightStart = effectiveLineNumber ?? 0;
  const highlightEnd = Math.max(
    highlightStart,
    effectiveLineEnd ?? highlightStart,
  );
  const singleLineHighlight = highlightStart === highlightEnd;
  const contentWindowLabel = getContentWindowLabel(fileData);
  const renderPlainLines = (startIndex: number, endIndex: number) => {
    const visibleLines = lines.slice(startIndex, endIndex);
    return visibleLines.length > 0 ? (
      <div
        className={viewerStyles.codeHighlighterPlain}
        data-code-highlighter-plain
      >
        <div className={viewerStyles.codeLineNumbers} data-code-line-numbers>
          {visibleLines.map((_, index) => {
            const num = contentStartLine + startIndex + index;
            return <div key={`ln-${num}`}>{num}</div>;
          })}
        </div>
        <pre className={viewerStyles.codeContent} data-code-content>
          <code>
            {visibleLines.map((line, index) => {
              const num = contentStartLine + startIndex + index;
              const inRange =
                effectiveLineNumber !== undefined &&
                num >= highlightStart &&
                num <= highlightEnd;
              const classes = [
                singleLineHighlight && inRange
                  ? viewerStyles.highlightedLine
                  : "",
                num === highlightStart ? viewerStyles.highlightedLineStart : "",
                num === highlightEnd ? viewerStyles.highlightedLineEnd : "",
              ]
                .filter(Boolean)
                .join(" ");
              return (
                <div
                  key={`line-${num}`}
                  ref={
                    effectiveLineNumber !== undefined && num === highlightStart
                      ? (element) => setHighlightedLineRef(element)
                      : undefined
                  }
                  className={classes || undefined}
                  data-line={num}
                  data-highlighted-line={
                    (singleLineHighlight && inRange) || undefined
                  }
                  data-highlighted-line-start={
                    num === highlightStart || undefined
                  }
                  data-highlighted-line-end={num === highlightEnd || undefined}
                >
                  {line || " "}
                </div>
              );
            })}
          </code>
        </pre>
      </div>
    ) : null;
  };
  const plainSplitIndex =
    splitCommentAfterLine === undefined
      ? null
      : Math.min(
          lines.length,
          Math.max(0, splitCommentAfterLine - contentStartLine + 1),
        );

  return (
    <div
      className={viewerStyles.fileViewerCode}
      data-file-viewer-code
      data-language={language}
      style={sourceStyle}
    >
      {plainSplitIndex !== null && commentEditor ? (
        <ReviewCommentSplitLayout
          before={renderPlainLines(0, plainSplitIndex)}
          editor={commentEditor}
          after={renderPlainLines(plainSplitIndex, lines.length)}
        />
      ) : lines.length > 0 ? (
        renderPlainLines(0, lines.length)
      ) : (
        <div
          className={viewerStyles.fileViewerEmptyContent}
          data-file-viewer-empty-content
        >
          No content read
        </div>
      )}
      {lines.length < contentLines.length && (
        <div
          className={viewerStyles.fileViewerTruncated}
          data-file-viewer-truncated
        >
          {t("fileViewerPlainTruncated" as never, {
            count: lines.length,
            total: contentLines.length,
          })}
        </div>
      )}
      {contentWindowLabel && (
        <div
          className={viewerStyles.fileViewerTruncated}
          data-file-viewer-truncated
        >
          {contentWindowLabel}
        </div>
      )}
    </div>
  );
}
