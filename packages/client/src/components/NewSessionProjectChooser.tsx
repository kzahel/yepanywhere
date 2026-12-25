import { type ReactNode, useMemo } from "react";
import type {
  NewProjectPanel,
  NewProjectTarget,
} from "../hooks/useNewProjectPanel";
import type { NewSessionProjectChooserState } from "../hooks/useNewSessionProjectChooser";
import type { NewSessionProjectSearch } from "../hooks/useNewSessionProjectSearch";
import { useI18n } from "../i18n";
import { projectNameForEntry } from "../lib/newProjectPath";
import { projectDisplayPath } from "../lib/newSessionProjects";
import type { NewSessionProjectState } from "../lib/newSessionProjectState";
import { shortenPath } from "../lib/text";
import styles from "./NewSessionForm.module.css";
import templateStyles from "./TemplateProjectForm.module.css";
import { Button, ButtonBase } from "./ui/Button";

interface ChooserProps {
  chooser: NewSessionProjectChooserState;
  project: NewSessionProjectState;
  search: NewSessionProjectSearch;
}

/** The New Session project summary, its search field and its project list. */
export function NewSessionProjectChooser({
  chooser,
  project,
  search,
  panel,
  target,
  projectsLoading,
  isStarting,
  newProjectAvailable,
}: ChooserProps & {
  panel: NewProjectPanel;
  target: NewProjectTarget;
  projectsLoading: boolean;
  isStarting: boolean;
  /** False for a launch or a fixed project, which never start a new one. */
  newProjectAvailable: boolean;
}) {
  const { t } = useI18n();
  const { isProjectChooserExpanded, projectChooserRef, toggleNewProject } =
    chooser;
  const { newProjectOpen, templateProjectBusy } = panel;
  const { projectPending, projectSnapshotPending } = project;
  const projectPanelRows = useProjectPanelRows({
    chooser,
    project,
    search,
    projectsLoading,
  });
  return (
    <div
      ref={projectChooserRef}
      className={`${styles.newSessionProjectChooser} ${isProjectChooserExpanded ? styles.expanded : ""}`}
      data-new-session-project-chooser
    >
      {/* The suggestion list drops below the search, not below New project. */}
      <div className={styles.projectSearchAnchor}>
        <div className={styles.newSessionProjectControls}>
          <ProjectSummary chooser={chooser} project={project} target={target} />
          <ProjectSearchField
            chooser={chooser}
            search={search}
            panel={panel}
            isStarting={isStarting}
          />
        </div>

        {projectPending && projectSnapshotPending && (
          <p className={styles.newSessionProjectEmpty} role="status">
            {t("newSessionProjectRefreshing")}
          </p>
        )}

        {newProjectAvailable && (
          <div className={templateStyles.expansion}>
            <Button
              aria-expanded={newProjectOpen}
              aria-controls="new-session-new-project"
              disabled={templateProjectBusy || isStarting}
              onClick={toggleNewProject}
            >
              {t("templateNewProject")}
            </Button>
          </div>
        )}
        {/* Shown over an open New project too: choosing a project closes it. */}
        {isProjectChooserExpanded && projectPanelRows && (
          <div
            id="new-session-project-panel"
            className={styles.newSessionProjectPanel}
          >
            <p className={styles.newSessionProjectFieldHint}>
              {t("newSessionProjectPathHint")}
            </p>

            <div
              className={styles.newSessionProjectSuggestions}
              data-new-session-project-suggestions
            >
              {projectPanelRows}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function useProjectPanelRows({
  chooser: {
    handleDetachedProject,
    handleProjectOptionSelect,
    isProjectChooserExpanded,
  },
  project: { canCreateDetached, currentProjectSelection, isDetachedProject },
  search: { hasCustomProjectPath, projectSuggestions },
  projectsLoading,
}: ChooserProps & { projectsLoading: boolean }) {
  const { t } = useI18n();
  return useMemo(() => {
    if (!isProjectChooserExpanded) return null;

    const rows: ReactNode[] = canCreateDetached
      ? [
          <button
            key="detached"
            type="button"
            className={`${styles.newSessionProjectOption} ${isDetachedProject ? styles.selected : ""}`}
            data-new-session-project-option
            data-selected={isDetachedProject || undefined}
            onClick={handleDetachedProject}
          >
            <span
              className={styles.newSessionProjectOptionName}
              data-new-session-project-option-name
            >
              {t("newSessionProjectDetached")}
            </span>
            <span className={styles.newSessionProjectOptionPath}>
              {t("newSessionProjectDetachedHint")}
            </span>
          </button>,
        ]
      : [];

    if (projectsLoading) {
      rows.push(
        <div key="loading" className={styles.newSessionProjectEmpty}>
          {t("newSessionLoading")}
        </div>,
      );
      return rows;
    }

    // An unmatched typed path is offered as a new project below the list.
    if (projectSuggestions.length === 0) {
      if (!hasCustomProjectPath)
        rows.push(
          <div key="no-matches" className={styles.newSessionProjectEmpty}>
            {t("newSessionProjectNoMatches")}
          </div>,
        );
      return rows;
    }

    rows.push(
      ...projectSuggestions.map((project) => (
        <button
          key={project.id}
          type="button"
          className={`${styles.newSessionProjectOption} ${currentProjectSelection?.id === project.id && !hasCustomProjectPath ? styles.selected : ""}`}
          data-new-session-project-option
          data-selected={
            (currentProjectSelection?.id === project.id &&
              !hasCustomProjectPath) ||
            undefined
          }
          onClick={() => handleProjectOptionSelect(project)}
          title={projectDisplayPath(project)}
        >
          <span
            className={styles.newSessionProjectOptionName}
            data-new-session-project-option-name
          >
            {project.name}
          </span>
          <span className={styles.newSessionProjectOptionPath}>
            {shortenPath(projectDisplayPath(project))}
          </span>
        </button>
      )),
    );

    return rows;
  }, [
    currentProjectSelection?.id,
    canCreateDetached,
    handleDetachedProject,
    handleProjectOptionSelect,
    hasCustomProjectPath,
    isDetachedProject,
    isProjectChooserExpanded,
    projectSuggestions,
    projectsLoading,
    t,
  ]);
}

/** The committed choice, or the project about to be started, as a button. */
function ProjectSummary({
  chooser: { isProjectChooserExpanded, setIsProjectChooserExpanded },
  project: { currentProjectSelection, isDetachedProject, projectPending },
  target: { newProjectPanelShown, newProjectTarget },
}: Omit<ChooserProps, "search"> & { target: NewProjectTarget }) {
  const { t } = useI18n();
  // A project about to be started is what the summary names, not the
  // selection the New project panel or a typed path replaced.
  const projectSummaryTitle = newProjectPanelShown
    ? (newProjectTarget && projectNameForEntry(newProjectTarget)) ||
      t("templateNewProject")
    : currentProjectSelection?.name ||
      (projectPending
        ? t("newSessionLoading")
        : t("newSessionProjectDetached"));
  const projectSummaryMeta = newProjectPanelShown
    ? (newProjectTarget?.path ?? "")
    : (projectDisplayPath(currentProjectSelection) ??
      (projectPending ? "" : t("newSessionProjectDetachedHint")));
  const displayedProjectSummaryMeta =
    newProjectPanelShown || currentProjectSelection
      ? shortenPath(projectSummaryMeta)
      : projectSummaryMeta;
  return (
    <ButtonBase
      className={styles.newSessionProjectSummary}
      data-new-session-project-summary
      onClick={() => setIsProjectChooserExpanded((prev) => !prev)}
      aria-expanded={isProjectChooserExpanded}
      aria-controls="new-session-project-panel"
    >
      <span className={styles.newSessionProjectSummaryBody}>
        <span
          className={styles.newSessionProjectSummaryTitle}
          data-new-session-project-summary-title
        >
          {projectSummaryTitle}
        </span>
        <span
          className={styles.newSessionProjectSummaryPath}
          title={projectSummaryMeta}
        >
          {isDetachedProject ? (
            <>
              <span className={styles.newSessionProjectSummaryPathLong}>
                {t("newSessionProjectDetachedHint")}
              </span>
              <span className={styles.newSessionProjectSummaryPathShort}>
                {t("newSessionProjectDetachedHintShort")}
              </span>
            </>
          ) : (
            displayedProjectSummaryMeta
          )}
        </span>
      </span>
      <svg
        className={styles.newSessionProjectSummaryChevron}
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <polyline points="6 9 12 15 18 9" />
      </svg>
    </ButtonBase>
  );
}

function ProjectSearchField({
  chooser: {
    handleProjectInputKeyDown,
    isProjectChooserExpanded,
    projectInputRef,
    setIsProjectChooserExpanded,
  },
  search: { projectInput, projectSuggestions, setProjectInput },
  panel: { newProjectOpen, setNewProjectOpen },
  isStarting,
}: Omit<ChooserProps, "project"> & {
  panel: NewProjectPanel;
  isStarting: boolean;
}) {
  const { t } = useI18n();
  const projectSuggestionOptions = useMemo(
    () =>
      projectSuggestions.map((project) => (
        <option key={project.id} value={projectDisplayPath(project)}>
          {project.name}
        </option>
      )),
    [projectSuggestions],
  );
  return (
    <>
      <label className={styles.newSessionProjectInlineField}>
        <span className={styles.newSessionProjectInlineLabel}>
          {t("newSessionProjectPathLabel")}
        </span>
        <input
          ref={projectInputRef}
          type="text"
          // The open New project panel replaces the selection, so the
          // search starts empty; typing here returns to searching.
          value={newProjectOpen ? "" : projectInput}
          onChange={(e) => {
            setNewProjectOpen(false);
            setProjectInput(e.target.value);
            if (!isProjectChooserExpanded) {
              setIsProjectChooserExpanded(true);
            }
          }}
          onFocus={() => setIsProjectChooserExpanded(true)}
          onKeyDown={handleProjectInputKeyDown}
          placeholder={t("newSessionProjectPathPlaceholder")}
          disabled={isStarting}
          className={styles.newSessionProjectInput}
          data-new-session-project-input
          spellCheck={false}
          list="new-session-project-options"
        />
      </label>
      <datalist id="new-session-project-options">
        {projectSuggestionOptions}
      </datalist>
    </>
  );
}
