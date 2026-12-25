import type { ReactNode, RefObject } from "react";
import type { MessageKey } from "../i18n";

/**
 * What the viewer toolbar's trailing button does, whatever the viewer is.
 *
 * A viewer that dismisses itself gets the default below; one whose dismissal
 * costs something — stopping an app, say — installs its own descriptor with
 * `setSessionViewerCloseAction`. Readers render this and never ask what kind
 * of viewer they are showing.
 */
export interface SessionViewerCloseAction {
  label: MessageKey;
  destructive?: boolean;
  busy?: boolean;
  run: () => void;
}

interface SessionViewerBase {
  id: string;
  sessionId: string;
  label: string;
  briefLabel?: string;
  closeAction?: SessionViewerCloseAction;
  /** Set when the session's own output opened it; absent means a user gesture. */
  openedBy?: "session";
}

interface PanelViewerRegistration extends SessionViewerBase {
  kind: "panel";
  onClose: () => void;
  title: ReactNode;
  actions?: ReactNode;
  contentRef?: RefObject<HTMLDivElement | null>;
  content: ReactNode;
}

interface FileViewerBase extends SessionViewerBase {
  kind: "file";
  filePath: string;
  lineSuffix: string;
  supportsRightPane?: boolean;
}

type FileViewerRegistration = FileViewerBase &
  (
    | { onClose: () => void; renderContent?: never }
    | {
        onClose?: () => void;
        renderContent: (inactive: boolean, rightPane?: boolean) => ReactNode;
      }
  );

export type SessionViewerRegistration =
  | PanelViewerRegistration
  | (SessionViewerBase & {
      kind: "vhost";
      url: string;
      /** The loopback URL the agent printed, before vhost rewriting. */
      sourceUrl?: string;
      onClose?: never;
      artifactToken?: string;
    })
  | (SessionViewerBase & { kind: "artifact"; url: string; onClose?: never })
  | FileViewerRegistration;

type ViewerCommands = {
  close: () => void;
  minimize: () => void;
  minimized: boolean;
  restore: () => void;
};

/** Layout and toolbar consumers never observe React content or source handlers. */
export type SessionViewerControllerState = (
  | (SessionViewerBase & { kind: "panel" })
  | FileViewerBase
  | Extract<SessionViewerRegistration, { kind: "artifact" | "vhost" }>
) &
  ViewerCommands;

/** Only the managed host subscribes to the current render payload. */
export type SessionViewerRenderState = SessionViewerRegistration &
  ViewerCommands;
