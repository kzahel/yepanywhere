import type { FileContentResponse } from "@yep-anywhere/shared";
import {
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
} from "react";
import {
  fileCommentLocation,
  getContentStartLine,
  markdownSelectionAfterBlock,
  sourceLineCommentAnchor,
} from "../lib/fileViewerContent";
import { extractMarkdownSnippetsFromSelection } from "../lib/markdownSelectionCopy";
import type { useSessionFileComments } from "./useSessionFileComments";

/**
 * A file viewer's comment mode: selecting text or clicking a source line
 * opens a draft, and leaving the viewer or the mode sends what was written.
 */
export function useFileViewerCommentMode({
  commentMode,
  setCommentMode,
  commentModeSupported,
  sessionFileComments,
  fileData,
  showPreview,
  viewerCommentPath,
  fileViewerBodyRef,
  markdownPreviewRef,
  onClose,
  onMinimize,
}: {
  commentMode: boolean;
  setCommentMode: Dispatch<SetStateAction<boolean>>;
  commentModeSupported: boolean;
  sessionFileComments: ReturnType<typeof useSessionFileComments>;
  fileData: FileContentResponse | null;
  showPreview: boolean;
  viewerCommentPath: string;
  fileViewerBodyRef: RefObject<HTMLDivElement | null>;
  markdownPreviewRef: RefObject<HTMLDivElement | null>;
  onClose?: () => void;
  onMinimize?: () => void;
}) {
  useEffect(() => {
    if (!commentMode || commentModeSupported) return;
    void sessionFileComments.flush();
    setCommentMode(false);
  }, [
    commentMode,
    commentModeSupported,
    sessionFileComments.flush,
    setCommentMode,
  ]);

  const openSelectionComment = useCallback(() => {
    const body = fileViewerBodyRef.current;
    if (!commentMode || !commentModeSupported || !body) return;
    const snippets = extractMarkdownSnippetsFromSelection(body);
    if (snippets.length === 0) return;
    const sourceLocations = snippets
      .map((snippet) => snippet.sourceLocation)
      .filter((location) => location?.filePath === viewerCommentPath);
    const lineStart =
      sourceLocations.length === snippets.length
        ? Math.min(
            ...sourceLocations.map((location) => location?.lineStart ?? 1),
          )
        : undefined;
    const lineEnd =
      sourceLocations.length === snippets.length
        ? Math.max(...sourceLocations.map((location) => location?.lineEnd ?? 1))
        : undefined;
    const afterBlock = showPreview
      ? markdownSelectionAfterBlock(
          markdownPreviewRef.current ?? body,
          snippets.at(-1)!.range,
        )
      : undefined;
    sessionFileComments.open({
      location: fileCommentLocation(viewerCommentPath, lineStart, lineEnd),
      quote: snippets.map((snippet) => snippet.markdown).join("\n\n"),
      preserveSelection: true,
      ...(!showPreview && lineEnd !== undefined ? { afterLine: lineEnd } : {}),
      ...(afterBlock === undefined ? {} : { afterBlock }),
    });
  }, [
    commentMode,
    commentModeSupported,
    fileViewerBodyRef,
    markdownPreviewRef,
    sessionFileComments.open,
    showPreview,
    viewerCommentPath,
  ]);

  useEffect(() => {
    if (!commentMode || !commentModeSupported) return;
    const body = fileViewerBodyRef.current;
    const doc = body?.ownerDocument;
    if (!body || !doc) return;
    let pointerSelecting = false;
    let scheduled = 0;
    const scheduleOpen = () => {
      window.clearTimeout(scheduled);
      scheduled = window.setTimeout(openSelectionComment, 0);
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (
        event.button === 0 &&
        event.target instanceof Node &&
        body.contains(event.target) &&
        !(
          event.target instanceof Element &&
          event.target.closest("button, input, textarea, select, a[href]")
        )
      ) {
        pointerSelecting = true;
      }
    };
    const handlePointerUp = () => {
      if (!pointerSelecting) return;
      pointerSelecting = false;
      scheduleOpen();
    };
    const handleSelectionChange = () => {
      const activeElement = doc.activeElement;
      if (
        activeElement instanceof Element &&
        activeElement.closest('[data-markdown-copy-ignore="true"]')
      ) {
        return;
      }
      if (!pointerSelecting) scheduleOpen();
    };
    doc.addEventListener("pointerdown", handlePointerDown, true);
    doc.addEventListener("pointerup", handlePointerUp, true);
    doc.addEventListener("pointercancel", handlePointerUp, true);
    doc.addEventListener("selectionchange", handleSelectionChange);
    scheduleOpen();
    return () => {
      window.clearTimeout(scheduled);
      doc.removeEventListener("pointerdown", handlePointerDown, true);
      doc.removeEventListener("pointerup", handlePointerUp, true);
      doc.removeEventListener("pointercancel", handlePointerUp, true);
      doc.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, [
    commentMode,
    commentModeSupported,
    fileViewerBodyRef,
    openSelectionComment,
  ]);

  const handleViewerBodyClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!commentMode || !commentModeSupported || !fileData?.content) return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          "button, input, textarea, select, a[href], [contenteditable='true']",
        )
      ) {
        return;
      }
      const selection = event.currentTarget.ownerDocument.getSelection();
      if (selection && !selection.isCollapsed) return;
      const line =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>("[data-line]")
          : null;
      const lineNumber = Number(line?.dataset.line);
      if (!Number.isInteger(lineNumber)) return;
      const anchor = sourceLineCommentAnchor(
        fileData.content,
        getContentStartLine(fileData),
        viewerCommentPath,
        lineNumber,
      );
      if (anchor) sessionFileComments.open(anchor);
    },
    [
      commentMode,
      commentModeSupported,
      fileData,
      sessionFileComments.open,
      viewerCommentPath,
    ],
  );

  const handleCommentModeToggle = useCallback(() => {
    setCommentMode((current) => {
      if (current) void sessionFileComments.flush();
      return !current;
    });
  }, [sessionFileComments.flush, setCommentMode]);
  const handleViewerBlur = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      if (!commentMode) return;
      const next = event.relatedTarget;
      if (!(next instanceof Node)) {
        sessionFileComments.persist();
        return;
      }
      const viewerScope =
        event.currentTarget.closest("dialog") ?? event.currentTarget;
      if (!viewerScope.contains(next)) void sessionFileComments.flush();
    },
    [commentMode, sessionFileComments.flush, sessionFileComments.persist],
  );
  const handleClose = useCallback(() => {
    void sessionFileComments.flush();
    onClose?.();
  }, [onClose, sessionFileComments.flush]);
  const handleMinimize = useCallback(() => {
    void sessionFileComments.flush();
    onMinimize?.();
  }, [onMinimize, sessionFileComments.flush]);

  return {
    handleViewerBodyClick,
    handleCommentModeToggle,
    handleViewerBlur,
    handleClose,
    handleMinimize,
  };
}
