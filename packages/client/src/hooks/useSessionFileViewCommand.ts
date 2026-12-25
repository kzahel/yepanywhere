import {
  type FileViewLineTarget,
  type FileViewSearchResult,
  parseFileViewArgument,
} from "@yep-anywhere/shared";
import { type RefObject, useMemo, useRef } from "react";
import { buildProjectFileViewUrl } from "../components/FileDiffViewLinks";
import { presentProjectFileViewer } from "../components/FilePathLink";
import { useToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import { toBrowserAppHref } from "../lib/appHref";
import type { CommentAnchor } from "../lib/commentAnchors";
import { resolveFileViewSubmission } from "../lib/fileViewCommand";
import { getProjectViewerFilePath } from "../lib/projectViewerFilePath";
import { recentProjectFileMentions } from "../lib/recentProjectPathLinks";
import type { SourceTransport } from "../lib/transport/types";
import type { getCachedWebTranscriptProjection } from "../lib/webTranscriptProjection";
import type { DraftControls } from "./useDraftPersistence";

/** The `/v` command: its search from the composer, and opening a result. */
export function useSessionFileViewCommand({
  projectId,
  actualSessionId,
  basePath,
  sourceTransport,
  activityRenderItems,
  draftControlsRef,
  quoteFromTranscript,
}: {
  projectId: string;
  actualSessionId: string;
  basePath: string;
  sourceTransport: SourceTransport;
  activityRenderItems: ReturnType<typeof getCachedWebTranscriptProjection>;
  draftControlsRef: RefObject<DraftControls | null>;
  quoteFromTranscript: (anchor: CommentAnchor) => void;
}) {
  const { t } = useI18n();
  const { showToast } = useToastContext();
  const fileViewCommandCountRef = useRef(0);

  /** Open one `/v` result the way a file link in this session opens. */
  const openFileViewEntry = (
    path: string,
    line: FileViewLineTarget | undefined,
  ): string => {
    const filePath = getProjectViewerFilePath(projectId, path);
    presentProjectFileViewer({
      id: `file-view-command-${++fileViewCommandCountRef.current}`,
      sessionId: actualSessionId,
      projectId,
      filePath,
      lineNumber: line?.lineNumber,
      lineEnd: line?.lineEnd,
      quoteReply: quoteFromTranscript,
      openInNewTabUrl: toBrowserAppHref(
        buildProjectFileViewUrl({
          basePath,
          filePath,
          lineNumber: line?.lineNumber,
          lineEnd: line?.lineEnd,
          projectId,
          viewMode: "full",
        }),
      ),
    });
    return filePath;
  };
  const openFileViewEntryRef = useRef(openFileViewEntry);
  openFileViewEntryRef.current = openFileViewEntry;
  // Stable across renders, so the composer is not re-rendered for it.
  const fileViewCommandOptions = useMemo(
    () => ({
      open: (path: string, line?: FileViewLineTarget) => {
        openFileViewEntryRef.current(path, line);
      },
    }),
    [],
  );

  /**
   * `/v parts…`: open the best-ranked matching file the way a file link in
   * this session opens (topics/view-command.md). The composer already emptied
   * on submit; a failure restores the typed command.
   */
  const handleFileViewCommand = async (argument: string) => {
    const controls = draftControlsRef.current;
    const fail = (message: string) => {
      controls?.restoreFromStorage();
      showToast(message, "error");
    };
    const { parts, line } = parseFileViewArgument(argument);
    if (!parts.length) {
      fail(t("fileViewNeedsPath", { command: "v" }));
      return;
    }
    const query = parts.join(" ");
    let result: FileViewSearchResult;
    try {
      result = await resolveFileViewSubmission(
        (path, init) => sourceTransport.fetch<FileViewSearchResult>(path, init),
        projectId,
        parts,
        recentProjectFileMentions(activityRenderItems),
      );
    } catch (error) {
      fail(
        t("fileViewSearchFailed", {
          query,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    const entry = result.entries[0];
    if (!entry) {
      fail(t("fileViewNoMatch", { query }));
      return;
    }
    controls?.confirmInputClear();
    const filePath = openFileViewEntry(entry.path, line);
    // A named path is unambiguous; a search that picked among several says so.
    if (entry.tier !== "path" && result.entries.length > 1) {
      showToast(
        t("fileViewOpenedOfMany", {
          path: filePath,
          count: `${result.entries.length}${result.truncated ? "+" : ""}`,
        }),
        "info",
      );
    }
  };

  return { fileViewCommandOptions, handleFileViewCommand };
}
