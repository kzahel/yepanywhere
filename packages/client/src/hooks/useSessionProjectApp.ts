import {
  type Dispatch,
  type SetStateAction,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";
import type { VoiceInputButtonRef } from "../components/VoiceInputButton";
import { useToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import type { NavigationLayoutContext } from "../layouts";
import type { SessionNavigationState } from "../lib/sessionNavigationState";
import { useCanUseBearerGrants } from "./useActingPrincipal";
import { useLongPress } from "./useLongPress";
import { useProjectAppUpdates } from "./useProjectAppUpdates";
import type { useSession } from "./useSession";
import { useSessionRightPane } from "./useSessionRightPane";
import { useSessionViewPublication } from "./useSessionViewPublication";
import type { useVersion } from "./useVersion";

type SessionState = ReturnType<typeof useSession>;

/** Whether the project App is open beside the session, and how it opened. */
export function useSessionProjectAppState(
  initialTarget: SessionNavigationState["projectApp"],
) {
  const [projectAppTarget] = useState(initialTarget);
  const [projectAppOpen, setProjectAppOpen] = useState(!!initialTarget);
  // Full view hides the session and sidebar behind the app until Back.
  const [projectAppFull, setProjectAppFull] = useState(false);
  // Which side last opened it, for the agent's view report.
  const [projectAppOpenedBy, setProjectAppOpenedBy] = useState<
    "session" | "user"
  >("user");
  const projectAppPress = useLongPress(() => {
    setProjectAppOpenedBy("user");
    setProjectAppOpen(true);
    setProjectAppFull(true);
  });
  const [projectAppVoice, setProjectAppVoice] =
    useState<VoiceInputButtonRef | null>(null);
  return {
    projectAppTarget,
    projectAppOpen,
    setProjectAppOpen,
    projectAppFull,
    setProjectAppFull,
    projectAppOpenedBy,
    setProjectAppOpenedBy,
    projectAppPress,
    projectAppVoice,
    setProjectAppVoice,
  };
}

export interface SessionSidePane {
  canUseBearerGrants: boolean;
  projectAppEnabled: boolean;
  /** The App is offered and open, whether beside the session or full view. */
  projectAppShown: boolean;
  rightPane: ReturnType<typeof useSessionRightPane>;
  rightPaneTarget: HTMLDivElement | null;
  setRightPaneTarget: Dispatch<SetStateAction<HTMLDivElement | null>>;
  viewerLayerTarget: HTMLDivElement | null;
  setViewerLayerTarget: Dispatch<SetStateAction<HTMLDivElement | null>>;
}

/**
 * What the session page shows beside the transcript: whether the project
 * offers an App, the right pane's own apps and viewers, and the report of
 * the current view to the agent. Opening a pane viewer closes the App, and
 * either one widens the layout.
 */
export function useSessionSidePane({
  app: {
    projectAppTarget,
    projectAppOpen,
    setProjectAppOpen,
    projectAppFull,
    projectAppOpenedBy,
    setProjectAppOpenedBy,
  },
  projectId,
  sessionId,
  basePath,
  projectServiceSupported,
  processState,
  messages,
  versionInfo,
  loading,
  isDomLingerParked,
  setRightPaneExpanded,
}: {
  app: ReturnType<typeof useSessionProjectAppState>;
  projectId: string;
  sessionId: string;
  basePath: string;
  projectServiceSupported: boolean;
  processState: SessionState["processState"];
  messages: SessionState["messages"];
  versionInfo: ReturnType<typeof useVersion>["version"];
  loading: boolean;
  isDomLingerParked: boolean;
  setRightPaneExpanded: NavigationLayoutContext["setRightPaneExpanded"];
}): SessionSidePane {
  const { t } = useI18n();
  const { showToast } = useToastContext();
  // Arriving from the project's App entry names a target; otherwise a project
  // that declares a root app still offers it, closed until asked for, and
  // opens it when a turn ends with the app newly declared or rebuilt. An open
  // app stays mounted across readings until the user closes it.
  const projectDeclaresApp = useProjectAppUpdates(
    projectId,
    projectServiceSupported,
    processState === "in-turn" || processState === "waiting-input",
    projectAppOpen,
    () => {
      setProjectAppOpenedBy("session");
      setProjectAppOpen(true);
    },
  );
  const projectAppEnabled =
    projectServiceSupported && (!!projectAppTarget || projectDeclaresApp);
  const [rightPaneTarget, setRightPaneTarget] = useState<HTMLDivElement | null>(
    null,
  );
  const [viewerLayerTarget, setViewerLayerTarget] =
    useState<HTMLDivElement | null>(null);
  // A limited user is refused operator app links, so those apps are not
  // offered to them; artifacts and their own sandboxed session apps still
  // are (topics/limited-users.md § Authorization).
  const canUseBearerGrants = useCanUseBearerGrants();
  const rightPane = useSessionRightPane(
    `${basePath}/${projectId}/${sessionId}`,
    messages,
    versionInfo?.artifactViewer,
    !isDomLingerParked && !loading,
    sessionId,
    {
      projectId,
      fetchAppLinks: canUseBearerGrants,
      onStopError: (message) =>
        showToast(t("sessionRightPaneStopFailed", { message }), "error"),
    },
  );
  useSessionViewPublication(
    sessionId,
    !isDomLingerParked && !loading,
    projectAppEnabled && projectAppOpen
      ? {
          target: projectAppTarget,
          full: projectAppFull,
          openedBy: projectAppOpenedBy,
        }
      : null,
  );
  useEffect(() => {
    if (rightPane.paneViewer?.id) setProjectAppOpen(false);
  }, [rightPane.paneViewer?.id, setProjectAppOpen]);
  useLayoutEffect(() => {
    if (isDomLingerParked) return;
    setRightPaneExpanded?.(
      rightPane.expanded || (projectAppEnabled && projectAppOpen),
    );
    return () => setRightPaneExpanded?.(false);
  }, [
    rightPane.expanded,
    projectAppEnabled,
    projectAppOpen,
    isDomLingerParked,
    setRightPaneExpanded,
  ]);
  return {
    canUseBearerGrants,
    projectAppEnabled,
    projectAppShown: projectAppEnabled && projectAppOpen,
    rightPane,
    rightPaneTarget,
    setRightPaneTarget,
    viewerLayerTarget,
    setViewerLayerTarget,
  };
}
