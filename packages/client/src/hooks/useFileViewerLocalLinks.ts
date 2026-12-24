import type { LocalResourceRef } from "@yep-anywhere/shared";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useCallback,
  useRef,
} from "react";
import { useLocalResourceClick } from "../components/LocalMediaModal";
import { scrollToMarkdownFragment } from "../lib/fileViewerContent";

/** Follows the file, media and fragment links in what a file viewer shows. */
export function useFileViewerLocalLinks({
  projectId,
  projectPath,
  markdownPreviewRef,
  fileViewerBodyRef,
}: {
  projectId: string;
  projectPath: string | null;
  markdownPreviewRef: RefObject<HTMLDivElement | null>;
  fileViewerBodyRef: RefObject<HTMLDivElement | null>;
}) {
  const {
    modal: localMediaModal,
    localFileModal,
    projectFileModal,
    handleClick: handleLocalResourceClick,
    handleContextMenu: handleLocalResourceContextMenu,
    openResource: openLocalResource,
    closeModal: closeLocalMediaModal,
    closeLocalFileModal,
    closeProjectFileModal,
    contextMenuElement: localResourceContextMenu,
  } = useLocalResourceClick({
    projectContext: { projectId, projectPath },
  });
  const localResourceClickRef = useRef(handleLocalResourceClick);
  const localResourceContextMenuRef = useRef(handleLocalResourceContextMenu);
  localResourceClickRef.current = handleLocalResourceClick;
  localResourceContextMenuRef.current = handleLocalResourceContextMenu;
  const handleMarkdownLocalResourceClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (
        scrollToMarkdownFragment(
          event,
          markdownPreviewRef.current,
          fileViewerBodyRef.current,
        )
      ) {
        return;
      }
      localResourceClickRef.current(event);
    },
    [fileViewerBodyRef, markdownPreviewRef],
  );
  const openLocalResourceRef = useRef(openLocalResource);
  openLocalResourceRef.current = openLocalResource;
  const handleHtmlPreviewLocalResourceLink = useCallback(
    (resource: LocalResourceRef, anchor: HTMLAnchorElement) => {
      openLocalResourceRef.current(resource, anchor);
    },
    [],
  );
  const handleMarkdownLocalResourceContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) =>
      localResourceContextMenuRef.current(event),
    [],
  );
  const handleLocalResourceKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key !== " ") return;
      const target = (event.target as HTMLElement).closest?.(
        "a[href]",
      ) as HTMLAnchorElement | null;
      if (!target) return;

      event.preventDefault();
      target.click();
    },
    [],
  );

  return {
    localMediaModal,
    localFileModal,
    projectFileModal,
    handleLocalResourceClick,
    handleLocalResourceContextMenu,
    handleLocalResourceKeyDown,
    handleMarkdownLocalResourceClick,
    handleMarkdownLocalResourceContextMenu,
    handleHtmlPreviewLocalResourceLink,
    closeLocalMediaModal,
    closeLocalFileModal,
    closeProjectFileModal,
    localResourceContextMenu,
  };
}
