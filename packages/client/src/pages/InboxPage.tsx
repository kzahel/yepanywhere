import { useCallback, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import {
  FleetInboxView,
  type InboxScope,
  InboxScopeControl,
} from "../components/FleetInboxView";
import { InboxContent } from "../components/InboxContent";
import { PageHeader } from "../components/PageHeader";
import { useFleetInboxScope } from "../hooks/useFleetInbox";
import { useProjects } from "../hooks/useProjects";
import { useI18n } from "../i18n";
import { MainContent, useNavigationLayout } from "../layouts";

/**
 * Global inbox page with project filter dropdown.
 * Shows sessions from all projects (or filtered to one) that need attention.
 */
export function InboxPage() {
  const { t } = useI18n();
  const { isWideScreen } = useNavigationLayout();
  const { projects } = useProjects();
  const [searchParams, setSearchParams] = useSearchParams();

  const projectId = searchParams.get("project") ?? undefined;
  const fleetScope = useFleetInboxScope(searchParams.get("scope") === "fleet");

  const handleScopeChange = useCallback(
    (scope: InboxScope) => {
      setSearchParams((current) => {
        const next = new URLSearchParams(current);
        if (scope === "fleet") next.set("scope", "fleet");
        else next.delete("scope");
        return next;
      });
    },
    [setSearchParams],
  );

  const handleProjectChange = useCallback(
    (newProjectId: string | undefined) => {
      if (newProjectId) {
        setSearchParams({ project: newProjectId });
      } else {
        setSearchParams({});
      }
    },
    [setSearchParams],
  );

  // Find project name for header when filtered
  const projectName = useMemo(() => {
    if (!projectId) return undefined;
    return projects.find((p) => p.id === projectId)?.name;
  }, [projectId, projects]);

  return (
    <MainContent isWideScreen={isWideScreen}>
      <PageHeader
        title={
          projectName && !fleetScope.active
            ? t("inboxTitleWithProject", { project: projectName })
            : t("inboxTitle")
        }
        crossHost={fleetScope.active}
        actions={
          fleetScope.offered ? (
            <InboxScopeControl
              scope={fleetScope.active ? "fleet" : "local"}
              onChange={handleScopeChange}
            />
          ) : undefined
        }
      />

      {fleetScope.active ? (
        <FleetInboxView fleet={fleetScope.fleet} />
      ) : (
        <InboxContent
          projectId={projectId}
          projects={projects}
          onProjectChange={handleProjectChange}
        />
      )}
    </MainContent>
  );
}
