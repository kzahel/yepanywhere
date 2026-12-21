import mediaStyles from "../../LocalMediaLink.module.css";
import viewerStyles from "../../FileViewer.module.css";
import pathStyles from "../../FilePathLink.module.css";

import codeStyles from "../CodeOutput.module.css";
import markdownStyles from "../../MarkdownPreview.module.css";
import { toolDisplayContracts } from "./toolDisplayContracts";
import { defineTool } from "./defineTool";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { ZodError } from "zod";
import { useSchemaValidationContext } from "../../../contexts/SchemaValidationContext";
import { usePublicShareContext } from "../../../contexts/PublicShareContext";
import { useOptionalSessionMetadata } from "../../../contexts/SessionMetadataContext";
import { useCurrentSourceRuntime } from "../../../contexts/SourceRuntimeContext";
import { useI18n } from "../../../i18n";
import { useInlineMedia } from "../../../hooks/useInlineMedia";
import { useQuoteableTextSource } from "../../../hooks/useQuoteableTextSource";
import { useRemoteImage } from "../../../hooks/useRemoteImage";
import { useTextTooltipAttributes } from "../../../hooks/useTooltipAppearance";
import { isMarkdownLikeFile } from "../../../lib/markdownFiles";
import { useScrollPreservingToggle } from "../../../lib/scrollAnchor";
import { fetchPublicShareRawFileBlob } from "../../../lib/publicShareFiles";
import {
  getStoredImageMediaId,
  sessionImageSource,
} from "../../../lib/sessionImageSource";
import {
  getPathBasename,
  getProjectRelativePath,
  makeDisplayPath,
} from "../../../lib/text";
import { validateToolResult } from "../../../lib/validateToolResult";
import {
  FILE_MARKDOWN_PREVIEW_BASE_DENSITY,
  MarkdownPreview,
} from "../../MarkdownPreview";
import { useImageResourceActions } from "../../ImageResourceActions";
import {
  fetchLocalMediaBlob,
  LocalMediaModal,
  type LocalMediaSource,
  useLocalFileScope,
} from "../../LocalMediaModal";
import { SchemaWarning } from "../../SchemaWarning";
import { ShikiHtml } from "../../ShikiHtml";
import { FilePathCopyButton } from "../../FilePathLink";
import { FilePathDisplay } from "../../ui/FilePathDisplay";
import { SessionFilePathLink } from "../../SessionFilePathLink";
import {
  FixedFontMathToggle,
  renderFixedFontMath,
  renderFixedFontRichContent,
} from "../../ui/FixedFontMathToggle";
import { InnerHtml } from "../../ui/InnerHtml";
import { ButtonBase, Button, IconButton } from "../../ui/Button";
import toggleStyles from "../../ui/FixedFontRenderToggle.module.css";
import { RenderModeGlyph } from "../../ui/RenderModeGlyph";
import { SegmentedControl } from "../../ui/SegmentedControl";
import type {
  ImageFile,
  PdfFile,
  ReadInput,
  ReadResult,
  TextFile,
} from "./types";
import styles from "./ReadRenderer.module.css";

const MARKDOWN_VIEW_OPTIONS = [
  { value: "source", label: "Source" },
  { value: "preview", label: "Preview" },
] as const;

/** Extended result type with server-rendered syntax highlighting */
type ReadResultWithAugment = ReadResult;

/**
 * Extract filename from path
 */
function getFileName(filePath: string): string {
  return getPathBasename(filePath);
}

/** Narrow the checked union without parsing the record again. */
function isCompleteTextFile(file: ReadResult["file"]): file is TextFile {
  return "content" in file && typeof file.content === "string";
}
function getResultFilePath(file: ReadResult["file"]): string {
  return "filePath" in file ? (file.filePath ?? "") : "";
}

/**
 * Read-dedup result: a non-error Read whose `file` omits content/lines because
 * the file was unchanged since the last Read. Render the link plus an
 * "unchanged" marker rather than implying an empty file.
 */
function ReadUnchangedResult({ filePath }: { filePath: string }) {
  const meta = useOptionalSessionMetadata();
  const displayPath = makeDisplayPath(filePath, meta?.projectPath);
  return (
    <div
      className={`${styles.readTextResult} ${styles.readTextInline}`}
      data-read-text-result
      data-read-text-inline
    >
      <ReadFilePathSummary displayPath={displayPath} filePath={filePath}>
        <span
          className={pathStyles.fileLineCountInline}
          data-file-line-count-inline
        >
          unchanged
        </span>
      </ReadFilePathSummary>
    </div>
  );
}

function getReadLineRange(file: TextFile): {
  lineEnd?: number;
  lineNumber?: number;
} {
  if (file.numLines <= 0) {
    return {};
  }
  const hasRange = file.startLine > 1 || file.numLines < file.totalLines;
  if (!hasRange) {
    return {};
  }
  const lineEnd = file.startLine + Math.max(1, file.numLines) - 1;
  return {
    lineEnd: lineEnd > file.startLine ? lineEnd : undefined,
    lineNumber: file.startLine,
  };
}

function getReadInputLineRange(input: ReadInput): {
  lineEnd?: number;
  lineNumber?: number;
} {
  if (input.offset === undefined) {
    return {};
  }
  const lineEnd =
    input.limit !== undefined
      ? input.offset + Math.max(1, input.limit) - 1
      : undefined;
  return {
    lineEnd:
      lineEnd !== undefined && lineEnd > input.offset ? lineEnd : undefined,
    lineNumber: input.offset,
  };
}

function renderReadMathPanel(html: string) {
  return (
    <div
      className={`${viewerStyles.fileViewerCode} ${codeStyles.fixedFontRenderedPanel}`}
      data-file-viewer-code
      data-fixed-font-rendered-panel
    >
      {/* KaTeX output is trusted HTML from local rendering. */}
      <InnerHtml
        className={codeStyles.fixedFontRenderedContent}
        data-fixed-font-rendered__content
        trustedHtml={html}
      />
    </div>
  );
}

function ReadFilePathSummary({
  children,
  displayPath,
  filePath,
  lineEnd,
  lineNumber,
}: {
  children?: ReactNode;
  displayPath: string;
  filePath: string;
  lineEnd?: number;
  lineNumber?: number;
}) {
  return (
    <span className={pathStyles.fileLinkLabel} data-file-link-label>
      <SessionFilePathLink
        displayPath={displayPath}
        filePath={filePath}
        lineEnd={lineEnd}
        lineNumber={lineNumber}
      />
      {children && <> {children}</>}
    </span>
  );
}

function ReadRangeLink({
  filePath,
  lineEnd,
  lineNumber,
  text,
}: {
  filePath: string;
  lineEnd?: number;
  lineNumber?: number;
  text: string;
}) {
  return (
    <SessionFilePathLink
      displayPath={text}
      filePath={filePath}
      lineEnd={lineEnd}
      lineNumber={lineNumber}
      showLineSuffix={false}
      viewMode="range"
      showCopyButton={false}
      showVersionControlLinks={false}
    />
  );
}

/**
 * Read tool use - shows file path being read
 */
function ReadToolUse({ input }: { input: ReadInput }) {
  const meta = useOptionalSessionMetadata();
  const displayPath = makeDisplayPath(input.file_path, meta?.projectPath);
  const lineRange = getReadInputLineRange(input);
  return (
    <div className={styles.readToolUse} data-read-tool-use>
      <span className={codeStyles.filePath} data-file-path>
        <SessionFilePathLink
          displayPath={displayPath}
          filePath={input.file_path}
          lineEnd={lineRange.lineEnd}
          lineNumber={lineRange.lineNumber}
        />
      </span>
      {(input.offset !== undefined || input.limit !== undefined) && (
        <span
          className={styles.readRange}
          data-read-range
          title={`offset ${input.offset ?? 0}, limit ${input.limit ?? "∞"}`}
        >
          {input.offset !== undefined && ` from line ${input.offset}`}
          {input.limit !== undefined && ` (${input.limit} lines)`}
        </span>
      )}
    </div>
  );
}

/**
 * Modal content for viewing file contents
 */
function FileModalContent({
  file,
  highlightedHtml,
  highlightedTruncated,
  renderedMarkdownHtml,
}: {
  file: TextFile;
  highlightedHtml?: string;
  highlightedTruncated?: boolean;
  renderedMarkdownHtml?: string;
}) {
  const { t } = useI18n();
  const isMarkdown = isMarkdownLikeFile(file.filePath);
  const clientMarkdownPreview = useMemo(() => {
    if (!isMarkdown || renderedMarkdownHtml) {
      return null;
    }
    const rendered = renderFixedFontRichContent(file.content, {
      baseFilePath: file.filePath,
    });
    return rendered.changed ? rendered.html : null;
  }, [file.content, file.filePath, isMarkdown, renderedMarkdownHtml]);
  const markdownHtml = isMarkdown
    ? (renderedMarkdownHtml ?? clientMarkdownPreview)
    : null;
  const hasMarkdownPreview = !!markdownHtml;
  const [showPreview, setShowPreview] = useState(false);
  const quoteSourceRef = useQuoteableTextSource<HTMLDivElement>(
    highlightedHtml || (showPreview && markdownHtml) ? file.content : null,
  );

  // For Shiki-highlighted code files: offer KaTeX-only math rendering (default off).
  // Uses renderFixedFontMath (not renderFixedFontRichContent) so markdown structural
  // transforms (headings, lists, tables) are never applied to source code.
  const mathRendered = useMemo(
    () => (highlightedHtml ? renderFixedFontMath(file.content) : null),
    [highlightedHtml, file.content],
  );
  const hasMathToggle = !!mathRendered?.changed;
  const [showMath, setShowMath] = useState(false);
  const { btnRef: mathBtnRef, handleClick: handleMathToggle } =
    useScrollPreservingToggle(showMath, () => setShowMath((v) => !v));
  const mathToggleLabel = showMath ? "Show source" : "Render math (LaTeX)";
  const mathToggleTooltip = useTextTooltipAttributes(mathToggleLabel);

  const lines = file.content.length > 0 ? file.content.split("\n") : [];

  const sourceView =
    file.content.length === 0 ? (
      <div
        className={viewerStyles.fileViewerEmptyContent}
        data-file-viewer-empty-content
      >
        No content read
      </div>
    ) : highlightedHtml ? (
      <div
        className={`${viewerStyles.fileViewerCode} ${viewerStyles.fileViewerCodeHighlighted}`}
        data-file-viewer-code
        data-file-viewer-code-highlighted
      >
        <ShikiHtml html={highlightedHtml} />
        {highlightedTruncated && (
          <div
            className={viewerStyles.fileViewerTruncated}
            data-file-viewer-truncated
          >
            Content truncated for highlighting (showing first 2000 lines)
          </div>
        )}
      </div>
    ) : (
      <div
        className={codeStyles.fileContentWithLines}
        data-file-content-with-lines
      >
        <div className={codeStyles.lineNumbers} data-line-numbers>
          {lines.map((_, i) => (
            <div key={`ln-${i + 1}`}>{file.startLine + i}</div>
          ))}
        </div>
        <pre className={codeStyles.lineContent} data-line-content>
          <code>{file.content}</code>
        </pre>
      </div>
    );

  const content =
    showPreview && markdownHtml ? (
      <MarkdownPreview
        html={markdownHtml}
        sourcePath={file.filePath}
        density={FILE_MARKDOWN_PREVIEW_BASE_DENSITY}
      />
    ) : highlightedHtml ? (
      // Code file: show math-rendered plain text when toggled on, Shiki otherwise.
      // Math mode loses syntax colouring intentionally — you asked for the formula.
      showMath && mathRendered ? (
        renderReadMathPanel(mathRendered.html)
      ) : (
        sourceView
      )
    ) : (
      // Filename-affiliated non-Markdown files use math-only rendering to avoid
      // treating source-code backticks, arrays, or operators as Markdown.
      <FixedFontMathToggle
        sourceText={file.content}
        renderMode={isMarkdown ? "rich" : "math"}
        sourceView={sourceView}
        renderRenderedView={(html) => renderReadMathPanel(html)}
      />
    );

  const toggleButton = hasMarkdownPreview && (
    <div
      className={markdownStyles.markdownViewToggle}
      data-markdown-view-toggle
    >
      <SegmentedControl
        size="small"
        aria-label={t("sourceViewMode")}
        options={MARKDOWN_VIEW_OPTIONS}
        value={showPreview ? "preview" : "source"}
        onChange={(view) => setShowPreview(view === "preview")}
      />
    </div>
  );
  const showSigma = !hasMarkdownPreview && hasMathToggle;

  return (
    <div
      className={viewerStyles.fileContentModal}
      data-file-content-modal
      ref={quoteSourceRef}
    >
      {toggleButton}
      {showSigma ? (
        <div
          className={codeStyles.fixedFontRenderToggle}
          data-fixed-font-render-toggle
        >
          {content}
          <IconButton
            variant="outline"
            elevated
            size="dense"
            ref={mathBtnRef}
            className={toggleStyles.button}
            data-fixed-font-toggle=""
            onClick={handleMathToggle}
            label={mathToggleLabel}
            {...mathToggleTooltip}
            aria-pressed={showMath}
          >
            <RenderModeGlyph />
          </IconButton>
        </div>
      ) : (
        content
      )}
    </div>
  );
}

/**
 * Text file result - clickable filename that opens modal
 */
function TextFileResult({
  file,
  highlightedHtml,
  highlightedTruncated,
  renderedMarkdownHtml,
}: {
  file: TextFile;
  highlightedHtml?: string;
  highlightedTruncated?: boolean;
  renderedMarkdownHtml?: string;
}) {
  const meta = useOptionalSessionMetadata();
  const displayPath = makeDisplayPath(file.filePath, meta?.projectPath);
  const hasReadLines = file.numLines > 0;
  const showRange =
    hasReadLines && (file.startLine > 1 || file.numLines < file.totalLines);
  const lineRange = getReadLineRange(file);

  return (
    <div
      className={`${styles.readTextResult} ${styles.readTextInline}`}
      data-read-text-result
      data-read-text-inline
    >
      <div className={pathStyles.fileRangeInline} data-file-range-inline>
        <SessionFilePathLink
          displayPath={displayPath}
          filePath={file.filePath}
          lineEnd={lineRange.lineEnd}
          lineNumber={lineRange.lineNumber}
        />
      </div>
      {showRange && (
        <div className={pathStyles.fileRangeInline} data-file-range-inline>
          <ReadRangeLink
            filePath={file.filePath}
            lineEnd={lineRange.lineEnd}
            lineNumber={lineRange.lineNumber}
            text={`lines ${file.startLine}–${file.startLine + file.numLines - 1}`}
          />{" "}
          of {file.totalLines}
        </div>
      )}
      {!hasReadLines && (
        <div className={pathStyles.fileRangeInline} data-file-range-inline>
          <span
            className={pathStyles.fileLineCountInline}
            data-file-line-count-inline
          >
            0 lines
          </span>
          {file.totalLines > 0 && <> of {file.totalLines}</>}
        </div>
      )}
      <FileModalContent
        file={file}
        highlightedHtml={highlightedHtml}
        highlightedTruncated={highlightedTruncated}
        renderedMarkdownHtml={renderedMarkdownHtml}
      />
    </div>
  );
}

function blobFromBase64(base64: string, type: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type });
}

function useReadImageViewer(
  file: ImageFile,
  filePath: string | undefined,
  mediaId: string | undefined,
) {
  const meta = useOptionalSessionMetadata();
  const publicShare = usePublicShareContext();
  const projectId = meta?.projectId;
  const sessionId = meta?.sessionId;
  const transport = useCurrentSourceRuntime().transport;
  const fileScope = useLocalFileScope();
  const [modalOpen, setModalOpen] = useState(false);
  const openViewer = useCallback(() => setModalOpen(true), []);
  const sessionSource = useMemo(
    () =>
      publicShare
        ? undefined
        : sessionImageSource(projectId, sessionId, mediaId),
    [mediaId, projectId, publicShare, sessionId],
  );
  const inlineBase64 = sessionSource ? undefined : file.base64;
  const loadProvidedBlob = useCallback(async () => {
    if (inlineBase64) return blobFromBase64(inlineBase64, file.type);
    if (publicShare && filePath) {
      return fetchPublicShareRawFileBlob(publicShare, null, filePath);
    }
    throw new Error("Read image result carries neither bytes nor a file path");
  }, [file.type, filePath, inlineBase64, publicShare]);
  const mediaSource = useMemo<LocalMediaSource | undefined>(
    () =>
      sessionSource ??
      (inlineBase64 || publicShare || !filePath
        ? { fetchBlob: loadProvidedBlob }
        : undefined),
    [filePath, inlineBase64, loadProvidedBlob, publicShare, sessionSource],
  );
  const fileName = filePath ? getFileName(filePath) : "image";
  const path = filePath ?? fileName;
  const loadBlob = useCallback(
    () =>
      fetchLocalMediaBlob(path, mediaSource, "inline", transport, fileScope),
    [fileScope, mediaSource, path, transport],
  );
  const imageActions = useImageResourceActions({
    fileName,
    filePath,
    loadBlob,
    onOpen: openViewer,
  });

  return {
    fileName,
    inlineBase64,
    loadBlob,
    openViewer,
    onContextMenu: imageActions.handleContextMenu,
    viewer: (
      <>
        {modalOpen && (
          <LocalMediaModal
            path={path}
            filePath={filePath ?? null}
            mediaType="image"
            mediaSource={mediaSource}
            onClose={() => setModalOpen(false)}
          />
        )}
        {imageActions.contextMenuElement}
      </>
    ),
  };
}

function ReadImagePath({
  displayPath,
  filePath,
  onContextMenu,
  openViewer,
}: {
  displayPath: string;
  filePath: string;
  onContextMenu: ReturnType<typeof useReadImageViewer>["onContextMenu"];
  openViewer: () => void;
}) {
  const meta = useOptionalSessionMetadata();
  return (
    <>
      <Button
        variant="link"
        aria-label={displayPath}
        onClick={openViewer}
        onContextMenu={onContextMenu}
        title={filePath}
      >
        <span className={pathStyles.filePathLinkName} data-file-path-link-name>
          <FilePathDisplay displayPath={displayPath} />
        </span>
      </Button>
      <FilePathCopyButton
        filePath={
          getProjectRelativePath(filePath, meta?.projectPath) ?? filePath
        }
      />
    </>
  );
}

function ReadImageSummary({
  children,
  file,
  filePath,
  displayPath,
  mediaId,
}: {
  children: ReactNode;
  file: ImageFile;
  filePath: string;
  displayPath: string;
  mediaId?: string;
}) {
  const { openViewer, onContextMenu, viewer } = useReadImageViewer(
    file,
    filePath,
    mediaId,
  );
  return (
    <span className={pathStyles.fileLinkLabel} data-file-link-label>
      <ReadImagePath
        displayPath={displayPath}
        filePath={filePath}
        openViewer={openViewer}
        onContextMenu={onContextMenu}
      />
      {children}
      {viewer}
    </span>
  );
}

function ImageFileResult({
  file,
  filePath,
}: {
  file: ImageFile;
  filePath?: string;
}) {
  const { t } = useI18n();
  const sizeKB = file.originalSize ? Math.round(file.originalSize / 1024) : 0;
  const { dimensions } = file;
  const meta = useOptionalSessionMetadata();
  const displayPath = filePath
    ? makeDisplayPath(filePath, meta?.projectPath)
    : null;
  const hasDimensions =
    dimensions?.originalWidth != null && dimensions?.originalHeight != null;

  const { inlineMediaExpandedByDefault } = useInlineMedia();
  const [override, setOverride] = useState<boolean | null>(null);
  const expanded = override ?? inlineMediaExpandedByDefault;
  const {
    fileName,
    inlineBase64,
    loadBlob,
    openViewer,
    onContextMenu,
    viewer,
  } = useReadImageViewer(file, filePath, undefined);
  const inlineDataUrl = inlineBase64
    ? `data:${file.type};base64,${inlineBase64}`
    : null;
  const { url: fetchedPreviewUrl, error: previewError } = useRemoteImage(
    filePath ?? null,
    expanded && !inlineBase64,
    loadBlob,
  );
  const previewUrl = inlineDataUrl ?? fetchedPreviewUrl;

  return (
    <div className={styles.readImageResult} data-read-image-result>
      <div className={mediaStyles.group}>
        <IconButton
          variant="outline"
          elevated
          size="dense"
          aria-expanded={expanded}
          label={expanded ? "Collapse image" : "Expand image"}
          title={expanded ? "Collapse inline preview" : "Expand inline preview"}
          onClick={() => setOverride(!expanded)}
        >
          {expanded ? "-" : "+"}
        </IconButton>
        {filePath && displayPath ? (
          <span className={pathStyles.fileRangeInline} data-file-range-inline>
            <ReadImagePath
              displayPath={displayPath}
              filePath={filePath}
              openViewer={openViewer}
              onContextMenu={onContextMenu}
            />
          </span>
        ) : (
          <span className={mediaStyles.type}>image</span>
        )}
      </div>
      {(hasDimensions || sizeKB > 0) && (
        <div className={styles.imageInfo} data-image-info>
          {hasDimensions && (
            <>
              {dimensions.originalWidth}x{dimensions.originalHeight}
            </>
          )}
          {hasDimensions && sizeKB > 0 && " "}
          {sizeKB > 0 && (
            <>
              ({sizeKB}
              {"\u202f"}kb)
            </>
          )}
        </div>
      )}
      {expanded &&
        (previewUrl ? (
          <ButtonBase
            className={styles.imagePreviewButton}
            aria-label={`Open ${fileName}`}
            onClick={openViewer}
            onContextMenu={onContextMenu}
          >
            <img
              className={styles.readImage}
              data-read-image
              src={previewUrl}
              alt="File content"
              width={dimensions?.displayWidth}
              height={dimensions?.displayHeight}
            />
          </ButtonBase>
        ) : (
          <span
            className={pathStyles.fileLineCountInline}
            data-file-line-count-inline
          >
            {previewError
              ? t("inlineImageUnavailable")
              : t("inlineImageLoading")}
          </span>
        ))}
      {viewer}
    </div>
  );
}

const PDF_TAB_OBJECT_URL_LIFETIME_MS = 60_000;

/**
 * Open base64 PDF data in a new browser tab
 */
function openPdfInNewTab(base64Data: string) {
  const byteChars = atob(base64Data);
  const byteArray = new Uint8Array(byteChars.length);
  for (let i = 0; i < byteChars.length; i++) {
    byteArray[i] = byteChars.charCodeAt(i);
  }
  const blob = new Blob([byteArray], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  window.open(url, "_blank");
  // The new tab resolves the URL asynchronously, so revoking at once could
  // leave it nothing to load; a loaded document keeps its own reference.
  setTimeout(() => URL.revokeObjectURL(url), PDF_TAB_OBJECT_URL_LIFETIME_MS);
}

/**
 * PDF file result - button to open in new tab
 */
function PdfFileResult({
  file,
  filePath,
}: {
  file: PdfFile;
  filePath?: string;
}) {
  const sizeKB = file.originalSize ? Math.round(file.originalSize / 1024) : 0;
  const fileName = filePath ? getFileName(filePath) : "document.pdf";
  const meta = useOptionalSessionMetadata();
  const displayPath = filePath
    ? makeDisplayPath(filePath, meta?.projectPath)
    : null;

  if (filePath && displayPath) {
    return (
      <div className={styles.readPdfResult} data-read-pdf-result>
        <ReadFilePathSummary displayPath={displayPath} filePath={filePath}>
          {sizeKB > 0 && (
            <span
              className={pathStyles.fileLineCountInline}
              data-file-line-count-inline
            >
              ({sizeKB}
              {"\u202f"}kb)
            </span>
          )}
          <span
            className={pathStyles.fileLineCountInline}
            data-file-line-count-inline
          >
            PDF
          </span>
        </ReadFilePathSummary>
      </div>
    );
  }

  const base64 = file.base64;
  if (!base64) {
    return (
      <div className={styles.readPdfResult} data-read-pdf-result>
        <span
          className={pathStyles.fileLineCountInline}
          data-file-line-count-inline
        >
          PDF
        </span>
      </div>
    );
  }

  return (
    <div className={styles.readPdfResult} data-read-pdf-result>
      <Button
        variant="outline"
        size="small"
        textFlow="wrap"
        mono
        className={pathStyles.fileLinkButton}
        data-file-link-button
        onClick={() => openPdfInNewTab(base64)}
      >
        {fileName}{" "}
        {sizeKB > 0 && (
          <span className={pathStyles.fileLineCount} data-file-line-count>
            ({sizeKB}
            {"\u202f"}kb)
          </span>
        )}
        <span className={pathStyles.fileLineCount} data-file-line-count>
          Open PDF
        </span>
      </Button>
    </div>
  );
}

/**
 * Read tool result - dispatches to text or image handler
 */
function ReadToolResult({
  input,
  result,
}: {
  input?: ReadInput;
  result: ReadResultWithAugment;
}) {
  const { enabled, reportValidationError, isToolIgnored } =
    useSchemaValidationContext();
  const [validationErrors, setValidationErrors] = useState<ZodError | null>(
    null,
  );

  useEffect(() => {
    if (enabled && result) {
      const validation = validateToolResult("Read", result);
      if (!validation.valid && validation.errors) {
        setValidationErrors(validation.errors);
        reportValidationError("Read", validation.errors);
      } else {
        setValidationErrors(null);
      }
    }
  }, [enabled, result, reportValidationError]);

  const showValidationWarning =
    enabled && validationErrors && !isToolIgnored("Read");

  if (!result?.file) {
    return (
      <div className={styles.readError} data-read-error>
        {showValidationWarning && validationErrors && (
          <SchemaWarning toolName="Read" errors={validationErrors} />
        )}
        Failed to read file
      </div>
    );
  }

  if (result.type === "pdf") {
    return (
      <>
        {showValidationWarning && validationErrors && (
          <SchemaWarning toolName="Read" errors={validationErrors} />
        )}
        <PdfFileResult
          file={result.file}
          filePath={input?.file_path ?? result.file.filePath}
        />
      </>
    );
  }

  if (result.type === "image") {
    return (
      <>
        {showValidationWarning && validationErrors && (
          <SchemaWarning toolName="Read" errors={validationErrors} />
        )}
        <ImageFileResult
          file={result.file}
          filePath={input?.file_path ?? result.file.filePath}
        />
      </>
    );
  }

  if (!isCompleteTextFile(result.file)) {
    return (
      <>
        {showValidationWarning && validationErrors && (
          <SchemaWarning toolName="Read" errors={validationErrors} />
        )}
        <ReadUnchangedResult
          filePath={getResultFilePath(result.file) || (input?.file_path ?? "")}
        />
      </>
    );
  }

  return (
    <>
      {showValidationWarning && validationErrors && (
        <SchemaWarning toolName="Read" errors={validationErrors} />
      )}
      <TextFileResult
        file={result.file}
        highlightedHtml={result._highlightedContentHtml}
        highlightedTruncated={result._highlightedTruncated}
        renderedMarkdownHtml={result._renderedMarkdownHtml}
      />
    </>
  );
}

/**
 * Interactive summary for Read tool - clickable filename that opens modal
 */
function ReadInteractiveSummary({
  input,
  result,
  isError,
  mediaId,
}: {
  input: ReadInput;
  result: ReadResultWithAugment | undefined;
  isError: boolean;
  mediaId?: string;
}) {
  const { enabled, reportValidationError, isToolIgnored } =
    useSchemaValidationContext();
  const [validationErrors, setValidationErrors] = useState<ZodError | null>(
    null,
  );

  useEffect(() => {
    if (enabled && result) {
      const validation = validateToolResult("Read", result);
      if (!validation.valid && validation.errors) {
        setValidationErrors(validation.errors);
        reportValidationError("Read", validation.errors);
      } else {
        setValidationErrors(null);
      }
    }
  }, [enabled, result, reportValidationError]);

  const showValidationWarning =
    enabled && validationErrors && !isToolIgnored("Read");

  const meta = useOptionalSessionMetadata();
  const displayPath = makeDisplayPath(input.file_path, meta?.projectPath);

  if (isError) {
    return (
      <span>
        <SessionFilePathLink
          displayPath={displayPath}
          filePath={input.file_path}
        />
        {showValidationWarning && validationErrors && (
          <SchemaWarning toolName="Read" errors={validationErrors} />
        )}
      </span>
    );
  }

  if (!result?.file) {
    return (
      <span>
        <SessionFilePathLink
          displayPath={displayPath}
          filePath={input.file_path}
        />
      </span>
    );
  }

  if (result.type === "pdf") {
    return (
      <ReadFilePathSummary displayPath={displayPath} filePath={input.file_path}>
        <span
          className={pathStyles.fileLineCountInline}
          data-file-line-count-inline
        >
          (PDF)
        </span>
        {showValidationWarning && validationErrors && (
          <SchemaWarning toolName="Read" errors={validationErrors} />
        )}
      </ReadFilePathSummary>
    );
  }

  if (result.type === "image") {
    return (
      <ReadImageSummary
        displayPath={displayPath}
        filePath={input.file_path}
        file={result.file}
        mediaId={mediaId}
      >
        <span
          className={pathStyles.fileLineCountInline}
          data-file-line-count-inline
        >
          (image)
        </span>
        {showValidationWarning && validationErrors && (
          <SchemaWarning toolName="Read" errors={validationErrors} />
        )}
      </ReadImageSummary>
    );
  }

  if (!isCompleteTextFile(result.file)) {
    return (
      <ReadFilePathSummary displayPath={displayPath} filePath={input.file_path}>
        <span
          className={pathStyles.fileLineCountInline}
          data-file-line-count-inline
        >
          unchanged
        </span>
        {showValidationWarning && validationErrors && (
          <SchemaWarning toolName="Read" errors={validationErrors} />
        )}
      </ReadFilePathSummary>
    );
  }

  const file = result.file;

  if (file.numLines <= 0) {
    return (
      <ReadFilePathSummary displayPath={displayPath} filePath={file.filePath}>
        <span
          className={pathStyles.fileLineCountInline}
          data-file-line-count-inline
        >
          0 lines
        </span>
        {showValidationWarning && validationErrors && (
          <SchemaWarning toolName="Read" errors={validationErrors} />
        )}
      </ReadFilePathSummary>
    );
  }

  return (
    <ReadFilePathSummary
      displayPath={displayPath}
      filePath={file.filePath}
      {...getReadLineRange(file)}
    >
      <span
        className={pathStyles.fileLineCountInline}
        data-file-line-count-inline
      >
        <ReadRangeLink
          filePath={file.filePath}
          text={`${file.numLines} lines`}
          {...getReadLineRange(file)}
        />
      </span>
      {showValidationWarning && validationErrors && (
        <SchemaWarning toolName="Read" errors={validationErrors} />
      )}
    </ReadFilePathSummary>
  );
}

export const readRenderer = defineTool(toolDisplayContracts.Read, {
  tool: "Read",

  renderToolUse(input, _context) {
    return <ReadToolUse input={input} />;
  },

  renderToolResult(result, _isError, _context, input) {
    return <ReadToolResult input={input} result={result} />;
  },

  renderFailure(failure) {
    return (
      <div className={styles.readError} data-read-error>
        {failure.content || "Failed to read file"}
      </div>
    );
  },

  getFailureSummary(_failure, input) {
    return input ? getFileName(input.file_path) : "Error";
  },

  getUseSummary(input) {
    return getFileName(input.file_path);
  },

  getResultSummary(result) {
    const r = result;
    if (!r?.file) return "Reading...";
    if (r.type === "pdf") return "PDF";
    if (r.type === "image") return "Image";
    if (!isCompleteTextFile(r.file)) return "unchanged";
    return r.file.numLines <= 0 ? "0 lines" : getFileName(r.file.filePath);
  },

  renderInteractiveSummary(input, result, isError, context) {
    return (
      <ReadInteractiveSummary
        input={input}
        result={result}
        isError={isError}
        mediaId={getStoredImageMediaId(context.toolResultMedia)}
      />
    );
  },
});
