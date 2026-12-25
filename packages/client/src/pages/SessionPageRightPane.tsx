import { ProjectAppViewer } from "../components/ProjectAppViewer";
import { SessionRightPane } from "../components/SessionRightPane";
import type { useProject } from "../hooks/useProjects";
import type {
  useSessionProjectAppState,
  SessionSidePane,
} from "../hooks/useSessionProjectApp";

/** Beside the session: the project App, or the right pane's apps and files. */
export function SessionPageRightPane({
  app: {
    projectAppTarget,
    projectAppOpen,
    setProjectAppOpen,
    projectAppFull,
    setProjectAppFull,
    projectAppVoice,
  },
  sidePane: { projectAppEnabled, rightPane, setRightPaneTarget },
  isWideScreen,
  projectId,
  project,
  insertQuotedSelection,
}: {
  app: ReturnType<typeof useSessionProjectAppState>;
  sidePane: SessionSidePane;
  isWideScreen: boolean;
  projectId: string;
  project: ReturnType<typeof useProject>["project"];
  insertQuotedSelection: (quotedText: string) => string | null;
}) {
  return (
    <SessionRightPane
      voice={projectAppVoice}
      pane={rightPane}
      wide={isWideScreen}
      fileContentRef={setRightPaneTarget}
      projectAppOpen={projectAppEnabled && projectAppOpen}
      fullView={projectAppEnabled && projectAppOpen && projectAppFull}
      onHideProjectApp={() =>
        projectAppFull ? setProjectAppFull(false) : setProjectAppOpen(false)
      }
      projectApp={
        projectAppEnabled && projectId ? (
          <ProjectAppViewer
            projectId={projectId}
            initialTarget={projectAppTarget}
            voice={projectAppVoice}
            // The session's own App button already offers its artifact.
            offerLatestArtifact={rightPane.apps.length === 0}
            projectName={project?.name}
            onComment={(text) => {
              setProjectAppFull(false);
              insertQuotedSelection(text);
            }}
            // From full view, Back returns to the session with the app
            // still beside it; from the pane, it closes the app.
            onBack={() =>
              projectAppFull
                ? setProjectAppFull(false)
                : setProjectAppOpen(false)
            }
            onFullView={
              projectAppFull ? undefined : () => setProjectAppFull(true)
            }
            // No new-session action: this session is already beside the app.
          />
        ) : undefined
      }
    />
  );
}
