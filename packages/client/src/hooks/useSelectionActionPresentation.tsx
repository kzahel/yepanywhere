import {
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from "react";
import { createPortal } from "react-dom";
import { PublishMobileSelectionReply } from "../contexts/MobileSelectionReplyContext";
import {
  type SourceContextMenuAction,
  useSourceContextMenu,
} from "../components/SourceContextMenu";
import {
  SelectionActionButton,
  SelectionActionCluster,
  type SelectionActionKind,
} from "../components/ui/SelectionActionCluster";
import type { CommentAnchor } from "../lib/commentAnchors";
import { writeClipboardRichText, writeClipboardText } from "../lib/clipboard";
import { getSemanticHtmlClipboardPayload } from "../lib/semanticHtmlClipboard";
import { getSelectionPlainText } from "../lib/selectionClipboard";
import { truncateText } from "../lib/text";
import { SESSION_FILE_COMMENT_MODE_ATTR } from "../lib/sessionFileComments";
import { useI18n } from "../i18n";
import {
  pointIntersectsSelection,
  type SelectionActionSnapshot,
  selectionContextMenuBelongsToBrowser,
  usesCoarsePrimaryPointer,
  useSelectionActionCapture,
} from "./useSelectionActionCapture";
import { useSelectionActionPreferences } from "./useSelectionActionPreferences";
import { usePublicMarkdownCopy } from "./usePublicMarkdownCopy";

interface UseSelectionActionPresentationOptions {
  applyQuoteAnchors: (
    anchors: readonly CommentAnchor[],
    typedPrefix?: string,
  ) => boolean;
  applyQuoteFromSelection: (typedPrefix?: string) => boolean;
  containerRef: RefObject<HTMLDivElement | null>;
  inert: boolean;
  isInteractiveTarget: (target: EventTarget | null) => boolean;
  onQuoteSelection?: (quotedText: string) => string | null;
  onStartNewSessionFromSelection?: (prefill: string) => void;
}

export interface SelectionActionPresentation {
  dismiss: () => void;
  floatingSelectionActions: ReactNode;
  mobileSelectionActions: ReactNode;
  selectionContextMenu: ReactNode;
}

interface EnabledSelectionAction {
  kind: SelectionActionKind;
  label: string;
}

function selectionUsesSessionFileCommentMode(
  snapshot: SelectionActionSnapshot,
): boolean {
  return snapshot.snippets.some(
    (snippet) =>
      snippet.sourceElement.closest(
        `[${SESSION_FILE_COMMENT_MODE_ATTR}="true"]`,
      ) !== null,
  );
}

function selectionText(snapshot: SelectionActionSnapshot): string {
  return getSelectionPlainText(snapshot.snippets);
}

function selectionSource(snapshot: SelectionActionSnapshot): string {
  return snapshot.snippets.map((snippet) => snippet.markdown).join("\n\n");
}

function selectionHasMarkdownFormatting(
  snapshot: SelectionActionSnapshot,
): boolean {
  return snapshot.snippets.some(
    (snippet) =>
      !snippet.isLiteral && snippet.markdown !== snippet.selectedText,
  );
}

function selectionQuote(snapshot: SelectionActionSnapshot): string {
  return snapshot.anchors.map((anchor) => anchor.quotedText).join("\n\n");
}

function selectionLocationLabel(
  snapshot: SelectionActionSnapshot,
): string | null {
  const locations = snapshot.snippets.map((snippet) => snippet.sourceLocation);
  if (locations.some((location) => location === undefined)) {
    return null;
  }
  const first = locations[0];
  if (
    !first ||
    locations.some(
      (location) =>
        location?.projectId !== first.projectId ||
        location.filePath !== first.filePath,
    )
  ) {
    return null;
  }
  const lineStart = Math.min(
    ...locations.map((location) => location?.lineStart ?? first.lineStart),
  );
  const lineEnd = Math.max(
    ...locations.map((location) => location?.lineEnd ?? first.lineEnd),
  );
  return `${first.filePath}:${lineStart}${lineEnd > lineStart ? `-${lineEnd}` : ""}`;
}

function newSessionSelectionPrefill(snapshot: SelectionActionSnapshot): string {
  const quote = selectionQuote(snapshot);
  const location = selectionLocationLabel(snapshot);
  return location ? `${location}\n\n${quote}` : quote;
}

export function useSelectionActionPresentation({
  applyQuoteAnchors,
  applyQuoteFromSelection,
  containerRef,
  inert,
  isInteractiveTarget,
  onQuoteSelection,
  onStartNewSessionFromSelection,
}: UseSelectionActionPresentationOptions): SelectionActionPresentation {
  const selectionActionPointerAppliedRef = useRef<SelectionActionKind | null>(
    null,
  );
  const {
    selectionQuoteActionEnabled,
    selectionTextCopyActionEnabled,
    selectionSourceCopyActionEnabled,
    selectionRichCopyActionEnabled,
    selectionNewSessionActionEnabled,
  } = useSelectionActionPreferences();
  const { t } = useI18n();
  const selectionMenu = useSourceContextMenu(t, {
    menu: t("sessionSelectionActionMenu" as never),
  });
  const { menu: selectionContextMenu, openAt: openSelectionContextMenuAt } =
    selectionMenu;

  const enabledSelectionActions = useMemo(() => {
    const actions: EnabledSelectionAction[] = [];
    if (selectionTextCopyActionEnabled) {
      actions.push({
        kind: "text",
        label: t("sessionCopySelectionText" as never),
      });
    }
    if (selectionSourceCopyActionEnabled) {
      actions.push({
        kind: "source",
        label: t("sessionCopySelectionSource"),
      });
    }
    if (selectionRichCopyActionEnabled) {
      actions.push({
        kind: "rich",
        label: t("sessionCopySelectionRich"),
      });
    }
    if (selectionQuoteActionEnabled && onQuoteSelection) {
      actions.push({
        kind: "quote",
        label: t("sessionQuoteSelection"),
      });
    }
    if (selectionNewSessionActionEnabled && onStartNewSessionFromSelection) {
      actions.push({
        kind: "newSession",
        label: t("sessionNewSessionFromSelection" as never),
      });
    }
    return actions;
  }, [
    onQuoteSelection,
    onStartNewSessionFromSelection,
    selectionNewSessionActionEnabled,
    selectionQuoteActionEnabled,
    selectionRichCopyActionEnabled,
    selectionSourceCopyActionEnabled,
    selectionTextCopyActionEnabled,
    t,
  ]);

  const actionsForSnapshot = useCallback(
    (snapshot: SelectionActionSnapshot) => {
      const hasMarkdown = selectionHasMarkdownFormatting(snapshot);
      const fileCommentMode = selectionUsesSessionFileCommentMode(snapshot);
      return enabledSelectionActions.filter(
        (action) =>
          (action.kind !== "source" || hasMarkdown) &&
          (action.kind !== "quote" || !fileCommentMode),
      );
    },
    [enabledSelectionActions],
  );
  const actionCountForSnapshot = useCallback(
    (snapshot: SelectionActionSnapshot) => actionsForSnapshot(snapshot).length,
    [actionsForSnapshot],
  );

  const capture = useSelectionActionCapture({
    actionCount: enabledSelectionActions.length,
    getActionCount: actionCountForSnapshot,
    containerRef,
    inert,
    isInteractiveTarget,
  });
  const publicCopy = usePublicMarkdownCopy(capture.state?.snapshot ?? null);

  useEffect(() => {
    if (inert || !onQuoteSelection || !selectionQuoteActionEnabled) return;
    const handleSelectionTyping = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.key.length !== 1 ||
        isInteractiveTarget(event.target)
      ) {
        return;
      }
      const snapshot = capture.captureSnapshot();
      if (snapshot && selectionUsesSessionFileCommentMode(snapshot)) return;
      if (!applyQuoteFromSelection(event.key)) return;
      capture.dismiss();
      event.preventDefault();
      event.stopPropagation();
    };

    window.addEventListener("keydown", handleSelectionTyping, true);
    return () =>
      window.removeEventListener("keydown", handleSelectionTyping, true);
  }, [
    applyQuoteFromSelection,
    capture.captureSnapshot,
    capture.dismiss,
    inert,
    isInteractiveTarget,
    onQuoteSelection,
    selectionQuoteActionEnabled,
  ]);

  const activateSelectionAction = useCallback(
    (kind: SelectionActionKind, snapshot: SelectionActionSnapshot): boolean => {
      if (kind === "text") {
        const text = selectionText(snapshot);
        if (!text) return false;
        void writeClipboardText(text);
        return true;
      }
      if (kind === "quote") {
        const applied = applyQuoteAnchors(snapshot.anchors);
        if (applied) capture.dismiss();
        return applied;
      }
      if (kind === "source") {
        const source = selectionSource(snapshot);
        if (!source) return false;
        void writeClipboardText(source);
        return true;
      }
      if (kind === "newSession") {
        if (!onStartNewSessionFromSelection) return false;
        onStartNewSessionFromSelection(newSessionSelectionPrefill(snapshot));
        return true;
      }

      const payload = getSemanticHtmlClipboardPayload(
        snapshot.root,
        snapshot.ranges,
      );
      if (!payload) return false;
      void writeClipboardRichText(payload.html, selectionText(snapshot));
      return true;
    },
    [applyQuoteAnchors, capture.dismiss, onStartNewSessionFromSelection],
  );

  const publishReply = useContext(PublishMobileSelectionReply);
  const excerpt =
    capture.state?.mobile &&
    !selectionUsesSessionFileCommentMode(capture.state.snapshot)
      ? truncateText(
          capture.state.snapshot.snippets[0]?.selectedText
            .trim()
            .replace(/\s+/g, " ") ?? "",
          80,
        )
      : "";
  useEffect(() => {
    if (
      !publishReply ||
      inert ||
      !onQuoteSelection ||
      !selectionQuoteActionEnabled ||
      !usesCoarsePrimaryPointer(window)
    )
      return;
    publishReply({
      excerpt,
      prepare() {
        const snapshot = capture.captureSnapshot();
        if (!snapshot || selectionUsesSessionFileCommentMode(snapshot))
          return null;
        return () => activateSelectionAction("quote", snapshot);
      },
    });
    return () => publishReply(null);
  }, [
    publishReply,
    inert,
    onQuoteSelection,
    selectionQuoteActionEnabled,
    excerpt,
    capture.captureSnapshot,
    activateSelectionAction,
  ]);

  const selectionContextMenuActions = useCallback(
    (snapshot: SelectionActionSnapshot): SourceContextMenuAction[] => {
      const actions: SourceContextMenuAction[] = [
        {
          label: t("sessionCopySelectionText" as never),
          onSelect: () => {
            activateSelectionAction("text", snapshot);
          },
        },
      ];
      if (selectionHasMarkdownFormatting(snapshot))
        actions.push({
          label: t("sessionCopySelectionSource" as never),
          onSelect: () => {
            activateSelectionAction("source", snapshot);
          },
        });
      actions.push({
        label: t("sessionCopySelectionRich"),
        onSelect: () => {
          activateSelectionAction("rich", snapshot);
        },
      });
      if (onQuoteSelection && !selectionUsesSessionFileCommentMode(snapshot)) {
        actions.push({
          label: t("sessionQuoteSelection" as never),
          onSelect: () => {
            activateSelectionAction("quote", snapshot);
          },
        });
      }
      if (publicCopy.available(snapshot))
        actions.push({
          label: t("publicMarkdownCopy"),
          onSelect: () => publicCopy.copyPublic(snapshot),
        });
      if (onStartNewSessionFromSelection) {
        actions.push({
          label: t("sessionNewSessionFromSelection" as never),
          onSelect: () => {
            activateSelectionAction("newSession", snapshot);
          },
        });
      }
      return actions;
    },
    [
      activateSelectionAction,
      onQuoteSelection,
      onStartNewSessionFromSelection,
      publicCopy.copyPublic,
      publicCopy.available,
      t,
    ],
  );

  useEffect(() => {
    if (inert) return;
    const root = containerRef.current;
    const doc = root?.ownerDocument;
    if (!root || !doc) return;
    const win = doc.defaultView ?? window;

    const handleContextMenu = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        isInteractiveTarget(event.target) ||
        selectionContextMenuBelongsToBrowser(event, win)
      ) {
        return;
      }
      const snapshot = capture.captureSnapshot();
      if (
        !snapshot ||
        !pointIntersectsSelection(snapshot, event.clientX, event.clientY)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      openSelectionContextMenuAt(
        event.clientX,
        event.clientY,
        doc.activeElement instanceof HTMLElement ? doc.activeElement : null,
        selectionContextMenuActions(snapshot),
      );
    };

    doc.addEventListener("contextmenu", handleContextMenu);
    return () => doc.removeEventListener("contextmenu", handleContextMenu);
  }, [
    capture.captureSnapshot,
    containerRef,
    inert,
    isInteractiveTarget,
    openSelectionContextMenuAt,
    selectionContextMenuActions,
  ]);

  const selectionActions = capture.state;
  const selectionActionsAreInPortal =
    selectionActions !== null &&
    selectionActions.snapshot.root !== containerRef.current;
  const mobileSelectionActionsTarget =
    selectionActions?.docked && typeof document !== "undefined"
      ? document.querySelector<HTMLElement>(
          "[data-selection-actions-mobile-slot]",
        )
      : null;
  const selectionActionsAreDocked =
    selectionActions?.docked === true && mobileSelectionActionsTarget !== null;
  const selectionActionCluster = selectionActions ? (
    <SelectionActionCluster
      docked={selectionActionsAreDocked}
      mobile={selectionActions.mobile}
      placement={selectionActions.side}
      style={
        selectionActionsAreDocked
          ? undefined
          : {
              top: `${selectionActions.top}px`,
              left: `${selectionActions.left}px`,
            }
      }
    >
      {actionsForSnapshot(selectionActions.snapshot).map(({ kind, label }) => (
        <SelectionActionButton
          key={kind}
          kind={kind}
          label={label}
          onContextMenu={(event) => {
            if (kind !== "source" && kind !== "text") return;
            event.preventDefault();
            event.stopPropagation();
            openSelectionContextMenuAt(
              event.clientX,
              event.clientY,
              event.currentTarget,
              selectionContextMenuActions(selectionActions.snapshot),
            );
          }}
          onKeyDown={(event) => {
            if (
              (kind === "source" || kind === "text") &&
              (event.key === "ContextMenu" ||
                (event.shiftKey && event.key === "F10"))
            ) {
              event.preventDefault();
              const rect = event.currentTarget.getBoundingClientRect();
              openSelectionContextMenuAt(
                rect.left,
                rect.bottom,
                event.currentTarget,
                selectionContextMenuActions(selectionActions.snapshot),
              );
            }
          }}
          onPointerDown={(event) => {
            selectionActionPointerAppliedRef.current = null;
            if (kind === "source" || kind === "text")
              selectionMenu.beginLongPressAt(
                event,
                event.currentTarget,
                selectionContextMenuActions(selectionActions.snapshot),
              );
          }}
          onPointerMove={selectionMenu.moveLongPressAt}
          onPointerCancel={selectionMenu.endLongPress}
          onPointerUp={(event) => {
            selectionMenu.endLongPress();
            if (selectionMenu.consumeLongPressClick()) {
              selectionActionPointerAppliedRef.current = kind;
              return;
            }
            if (event.button !== 0) return;
            if (selectionActions.mobile) {
              event.preventDefault();
              if (activateSelectionAction(kind, selectionActions.snapshot)) {
                selectionActionPointerAppliedRef.current = kind;
              }
            }
          }}
          onClick={() => {
            if (selectionActionPointerAppliedRef.current === kind) {
              selectionActionPointerAppliedRef.current = null;
              return;
            }
            activateSelectionAction(kind, selectionActions.snapshot);
          }}
        />
      ))}
    </SelectionActionCluster>
  ) : null;

  const mobileSelectionActions =
    selectionActionsAreDocked && selectionActionCluster
      ? createPortal(selectionActionCluster, mobileSelectionActionsTarget)
      : null;
  const floatingSelectionActions =
    selectionActions && !selectionActionsAreDocked
      ? selectionActionsAreInPortal
        ? selectionActions.snapshot.root.isConnected
          ? createPortal(selectionActionCluster, selectionActions.snapshot.root)
          : null
        : selectionActionCluster
      : null;

  return {
    dismiss: capture.dismiss,
    floatingSelectionActions,
    mobileSelectionActions,
    selectionContextMenu: (
      <>
        {selectionContextMenu}
        {publicCopy.shareDialog}
      </>
    ),
  };
}
