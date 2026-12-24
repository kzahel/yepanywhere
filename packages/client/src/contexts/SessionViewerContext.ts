import { createContext, useContext } from "react";

/**
 * What content inside a session's viewer host may ask of it. Kept apart from
 * the host component: file links read these, and the viewers the host renders
 * contain file links.
 */

export const SessionViewerContext = createContext<string | null>(null);

/** The session whose managed viewer this content may publish to. */
export function useSessionViewerSessionId(): string | null {
  return useContext(SessionViewerContext);
}

export const SessionFileViewerHostContext = createContext<{
  target: HTMLElement | null;
  inactive: boolean;
  /**
   * The viewer is a column beside the live session (the wide right pane), not
   * a layer over it, so it must not take document-level Escape or the scroll
   * lock from the session's own controls.
   */
  docked: boolean;
} | null>(null);

export function useSessionFileViewerHost() {
  return useContext(SessionFileViewerHostContext);
}

export const SessionArtifactLinkContext = createContext<
  ((url: string, label: string) => boolean) | null
>(null);

/** Opens an artifact URL in the session's viewer; false when it is not one. */
export function useSessionArtifactLink() {
  return useContext(SessionArtifactLinkContext);
}
