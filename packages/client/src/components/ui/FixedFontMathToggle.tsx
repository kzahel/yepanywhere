import codeStyles from "../renderers/CodeOutput.module.css";
import type { ProjectPathLinkTarget } from "@yep-anywhere/shared";
import {
  type ClipboardEventHandler,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePublicShareContext } from "../../contexts/PublicShareContext";
import { useGlossaryArtifact } from "../../contexts/GlossaryContext";
import { useProjectPathLinkSettings } from "../../contexts/ProjectPathLinkSettingsContext";
import { annotateProjectPathLinksHtml } from "../../lib/projectPathLinks";
import {
  type RenderMode,
  useRenderModeToggle,
} from "../../contexts/RenderModeContext";
import {
  sessionFileFolder,
  useOptionalSessionMetadata,
} from "../../contexts/SessionMetadataContext";
import { useRemoteBasePath } from "../../hooks/useRemoteBasePath";
import {
  getTextTooltipAttributes,
  useTooltipMode,
} from "../../hooks/useTooltipAppearance";
import { annotateGlossaryHtml } from "../../lib/glossary/annotateGlossaryHtml";
import {
  extractMarkdownSnippetsFromSelection,
  registerMarkdownCopySource,
} from "../../lib/markdownSelectionCopy";
import { useScrollPreservingToggle } from "../../lib/scrollAnchor";
import { copySemanticHtmlSelectionToClipboard } from "../../lib/semanticHtmlClipboard";
import { getSelectionPlainText } from "../../lib/selectionClipboard";
import { FileViewerModal } from "../FilePathLink";
import { createPublicShareFileViewerSource } from "../publicShareFileViewerSource";
import { IconButton } from "./Button";
import {
  type FixedFontRenderMode,
  type RenderedMathResult,
  renderFixedFontMath,
  renderFixedFontRichContent,
  stripAnsiEscapes,
} from "./fixedFontRichContent";
import toggleStyles from "./FixedFontRenderToggle.module.css";
import { RenderModeGlyph } from "./RenderModeGlyph";

interface FixedFontMathToggleProps {
  sourceText: string;
  sourceView: ReactNode;
  renderRenderedView: (html: string) => ReactNode;
  initialMode?: RenderMode;
  diffAware?: boolean;
  baseFilePath?: string;
  precomputedRendered?: RenderedMathResult;
  renderMode?: FixedFontRenderMode;
  projectPathLinks?: readonly ProjectPathLinkTarget[];
}

function applyRenderedTooltipMode(
  html: string,
  tooltipMode: "themed" | "native",
): string {
  return tooltipMode === "themed"
    ? html
    : html.replace(
        / data-tooltip="([^"]*)"/g,
        (_match, text: string) => ` title="${text}"`,
      );
}

export function FixedFontMathToggle({
  sourceText,
  sourceView,
  renderRenderedView,
  diffAware,
  baseFilePath,
  initialMode,
  precomputedRendered,
  renderMode = "rich",
  projectPathLinks,
}: FixedFontMathToggleProps) {
  const sessionMetadata = useOptionalSessionMetadata();
  const publicShare = usePublicShareContext();
  const basePath = useRemoteBasePath();
  const tooltipMode = useTooltipMode();
  const { projectPaths, mentionedDirectories } = useProjectPathLinkSettings();
  const glossary = useGlossaryArtifact(baseFilePath);
  const [viewerLink, setViewerLink] = useState<{
    filePath: string;
    href: string | null;
    lineNumber?: number;
    lineEnd?: number;
  } | null>(null);
  const copySourceRef = useRef<HTMLDivElement | null>(null);
  const quoteSourceText = useMemo(
    () => stripAnsiEscapes(sourceText),
    [sourceText],
  );
  const publicShareFileViewerSource = useMemo(
    () =>
      publicShare ? createPublicShareFileViewerSource(publicShare) : undefined,
    [publicShare],
  );
  const rendered = useMemo(
    () =>
      precomputedRendered ??
      (renderMode === "math"
        ? renderFixedFontMath(sourceText, { diffAware })
        : renderFixedFontRichContent(sourceText, {
            diffAware,
            projectId: sessionMetadata?.files.projectId,
            projectPath: sessionMetadata?.files.projectPath ?? undefined,
            baseFilePath,
            basePath,
            publicShare,
            projectPathLinks,
          })),
    [
      precomputedRendered,
      sourceText,
      renderMode,
      diffAware,
      sessionMetadata?.files.projectId,
      sessionMetadata?.files.projectPath,
      baseFilePath,
      basePath,
      publicShare,
      projectPathLinks,
    ],
  );
  const { showRendered, toggleLocalMode } = useRenderModeToggle(
    rendered.changed,
    {
      initialMode,
      renderWhenDisabled: false,
      resetDependencies: [sourceText, renderMode],
    },
  );
  const { btnRef: toggleBtnRef, handleClick: handleToggleClick } =
    useScrollPreservingToggle(showRendered, toggleLocalMode);
  const presentedHtml = useMemo(() => {
    const linkedHtml = annotateProjectPathLinksHtml(
      rendered.html,
      undefined,
      sessionMetadata?.files.projectId,
      publicShare,
      { projectPaths, mentionedDirectories },
    ).html;
    const tooltipHtml = applyRenderedTooltipMode(linkedHtml, tooltipMode);
    return annotateGlossaryHtml(
      tooltipHtml,
      glossary.state === "ready" && glossary.result?.status === "ready"
        ? glossary.result.artifact
        : undefined,
    ).html;
  }, [
    glossary,
    rendered.html,
    tooltipMode,
    projectPaths,
    mentionedDirectories,
    sessionMetadata?.files.projectId,
    publicShare,
  ]);

  useEffect(() => {
    const element = copySourceRef.current;
    if (!element || !quoteSourceText.trim()) {
      return;
    }
    return registerMarkdownCopySource(
      element,
      quoteSourceText,
      undefined,
      showRendered && rendered.changed ? "rendered" : "literal",
    );
  }, [quoteSourceText, showRendered, rendered.changed]);

  const handleRenderedClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const link = (event.target as Element | null)?.closest?.(
        "a[data-fixed-font-file-path]",
      ) as HTMLAnchorElement | null;
      if (!link) {
        return;
      }
      if (
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setViewerLink({
        filePath: link.dataset.fixedFontFilePath ?? "",
        href: link.getAttribute("href"),
        lineNumber: Number(link.dataset.yaLine) || undefined,
        lineEnd: Number(link.dataset.yaLineEnd) || undefined,
      });
    },
    [],
  );
  const handleRenderedCopy: ClipboardEventHandler<HTMLDivElement> = useCallback(
    (event) => {
      const sourceRoot = copySourceRef.current;
      const text = sourceRoot
        ? getSelectionPlainText(
            extractMarkdownSnippetsFromSelection(sourceRoot),
          )
        : "";
      const copied = copySemanticHtmlSelectionToClipboard(
        event.nativeEvent,
        event.currentTarget,
      );
      if (copied && text) {
        event.clipboardData.setData("text/plain", text);
      }
    },
    [],
  );
  const viewerProjectId =
    sessionMetadata && viewerLink
      ? sessionFileFolder(sessionMetadata, viewerLink.filePath).projectId
      : (publicShare?.projectId ?? "");
  // The link was rendered with the session's folder; another needs its own.
  const viewerHref =
    !sessionMetadata || viewerProjectId === sessionMetadata.files.projectId
      ? viewerLink?.href
      : undefined;

  return (
    <div
      ref={copySourceRef}
      className={codeStyles.fixedFontRenderToggle}
      data-fixed-font-render-toggle
      data-render-mode={
        showRendered && rendered.changed ? "rendered" : "source"
      }
    >
      {showRendered && rendered.changed ? (
        // biome-ignore lint/a11y/noStaticElementInteractions: click is delegated to rendered file links inside the HTML
        // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard activation remains on descendant links
        <div onClick={handleRenderedClick} onCopy={handleRenderedCopy}>
          {renderRenderedView(presentedHtml)}
        </div>
      ) : (
        sourceView
      )}
      {rendered.changed && (
        <IconButton
          variant="outline"
          elevated
          size="dense"
          ref={toggleBtnRef}
          className={toggleStyles.button}
          data-fixed-font-toggle=""
          onClick={handleToggleClick}
          label={showRendered ? "Show source" : "Show rendered view"}
          {...getTextTooltipAttributes(
            showRendered ? "Show source" : "Show rendered view",
            tooltipMode,
          )}
          aria-pressed={showRendered}
        >
          <RenderModeGlyph />
        </IconButton>
      )}
      {viewerLink && viewerProjectId !== "" && (
        <FileViewerModal
          projectId={viewerProjectId}
          filePath={viewerLink.filePath}
          lineNumber={viewerLink.lineNumber}
          lineEnd={viewerLink.lineEnd}
          source={publicShareFileViewerSource}
          openInNewTabUrl={viewerHref}
          onClose={() => setViewerLink(null)}
        />
      )}
    </div>
  );
}
