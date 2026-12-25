import type { RefObject } from "react";
import {
  EMPTY_FOLDER_CHOICE,
  type NewProjectPanel,
  type NewProjectTarget,
} from "../hooks/useNewProjectPanel";
import { useI18n } from "../i18n";
import { UI_KEYS } from "../lib/storageKeys";
import { shortenPath } from "../lib/text";
import styles from "./NewSessionForm.module.css";
import { ProjectStartPalette, templateChoiceKey } from "./TemplateProjectForm";

interface SectionProps {
  panel: NewProjectPanel;
  target: NewProjectTarget;
  isStarting: boolean;
}

/**
 * The New project panel: the folder's name or path, what Start will do there,
 * and the starting points. A grid row of its own, below both the composer and
 * the project column, so the palette spreads across the page width instead of
 * stretching the narrow project column (and never sits under the project
 * list).
 */
export function NewProjectSection({
  panel,
  target,
  isStarting,
  entryRef: newProjectEntryRef,
}: SectionProps & { entryRef: RefObject<HTMLInputElement | null> }) {
  const { t } = useI18n();
  const {
    newProjectOpen,
    newProjectEntry,
    setNewProjectEntry,
    templateProjectBusy,
  } = panel;
  const { newProjectOffersStart, newProjectTarget } = target;
  return (
    <section
      id="new-session-new-project"
      className={styles.newProject}
      aria-label={t("templateNewProject")}
    >
      {newProjectOpen ? (
        <label className={styles.newProjectField}>
          <span>{t("newProjectEntryLabel")}</span>
          <input
            type="text"
            value={newProjectEntry}
            onChange={(event) => setNewProjectEntry(event.target.value)}
            placeholder={t("newProjectEntryPlaceholder")}
            disabled={isStarting || templateProjectBusy}
            spellCheck={false}
            ref={newProjectEntryRef}
          />
        </label>
      ) : null}
      <p className={styles.newProjectTarget}>
        {newProjectTarget?.path
          ? t(
              targetDescriptionKey(
                target.newProjectFolderState,
                newProjectOpen,
              ),
              {
                path: shortenPath(newProjectTarget.path),
              },
            )
          : t("newProjectNeedsName")}
      </p>
      {newProjectOffersStart && (
        <NewProjectStartChoices
          panel={panel}
          target={target}
          isStarting={isStarting}
        />
      )}
    </section>
  );
}

function targetDescriptionKey(
  newProjectFolderState: NewProjectTarget["newProjectFolderState"],
  newProjectOpen: boolean,
) {
  if (newProjectFolderState === "contents") return "newProjectExistingFolder";
  if (newProjectFolderState === "empty") return "newProjectEmptyFolderExists";
  if (newProjectFolderState === "file") return "newProjectPathIsFile";
  if (newProjectOpen) return "newProjectCreates";
  return newProjectFolderState === "missing"
    ? "newProjectNoFolder"
    : "newProjectFromSearch";
}

function NewProjectStartChoices({
  panel: { setNewProjectChoice, setNewProjectGitInit, templateProjectBusy },
  target: {
    newProjectInitializesGit,
    newProjectTarget,
    newProjectTemplate,
    newProjectTemplates,
    projectCreationGitChoice,
  },
  isStarting,
}: SectionProps) {
  const { t } = useI18n();
  return (
    <>
      <ProjectStartPalette
        name="new-session-project-start"
        legend={t("newProjectStartFrom")}
        disabled={isStarting || templateProjectBusy}
        choices={[
          {
            key: EMPTY_FOLDER_CHOICE,
            title: t("newProjectEmptyFolder"),
            description: t("newProjectEmptyFolderHint"),
          },
          ...newProjectTemplates.map((template) => ({
            key: templateChoiceKey(template),
            title: template.title,
            description: template.description,
            icon: template.icon,
          })),
        ]}
        selected={
          newProjectTemplate
            ? templateChoiceKey(newProjectTemplate)
            : EMPTY_FOLDER_CHOICE
        }
        onSelect={setNewProjectChoice}
      />
      {!newProjectTemplate && (
        <>
          <label className={styles.newProjectGit}>
            <input
              type="checkbox"
              checked={newProjectInitializesGit}
              disabled={!projectCreationGitChoice || isStarting}
              onChange={(event) => {
                setNewProjectGitInit(event.target.checked);
                localStorage.setItem(
                  UI_KEYS.newProjectGitInit,
                  String(event.target.checked),
                );
              }}
            />
            {t("newProjectGitInit")}
          </label>
          {newProjectTarget?.path && (
            <p className={styles.newProjectPlan}>
              {t(
                newProjectInitializesGit
                  ? "newProjectPlanGit"
                  : "newProjectPlan",
              )}
            </p>
          )}
        </>
      )}
    </>
  );
}
