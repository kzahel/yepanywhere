import type { LocalResourceRef } from "@yep-anywhere/shared";
import type { ViewerFindSource } from "../lib/viewerFind";

export interface ArtifactPreviewProps {
  html: string;
  path: string;
  projectId?: string;
  title: string;
  className?: string;
  /** Start only when the owning viewer received an explicit preview click. */
  autoStart?: boolean;
  /** Direct isolated grant for new-tab gestures only, never a copied viewer link. */
  onLocalGrant?: (url: string | undefined) => void;
  /** The owning viewer may supply the source/preview toggle in its header. */
  showControls?: boolean;
  toolbarHost?: HTMLElement | null;
  /** Changing this remounts a running frame so it refetches from disk. */
  reloadKey?: number;
  /**
   * The frame now showing, so the owning viewer can search it: the scriptless
   * preview directly, a running artifact through its find agent.
   */
  onFindSource?: (source: ViewerFindSource | null) => void;
  /** The file's absolute path, so the preview's relative links name files. */
  documentPath?: string | null;
  /**
   * Opens a file the scriptless preview links to. The frame cannot open it
   * itself: it has no scripts, no popups, and no file base URL.
   */
  onLocalResourceLink?: (
    resource: LocalResourceRef,
    anchor: HTMLAnchorElement,
  ) => void;
}
