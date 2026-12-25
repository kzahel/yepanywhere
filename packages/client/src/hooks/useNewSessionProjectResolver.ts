import { type RefObject, useCallback } from "react";
import { api } from "../api/client";
import type { useToastContext } from "../contexts/ToastContext";
import type { useI18n } from "../i18n";
import { isAnchoredPath, settlePathEntry } from "../lib/newProjectPath";
import { findProjectByInput } from "../lib/newSessionProjects";
import type { Project } from "../types";
import type { NewProjectPanel, NewProjectTarget } from "./useNewProjectPanel";
import type { NewSessionProjectSearch } from "./useNewSessionProjectSearch";

/**
 * Turns what the New Session form names into a project id at start or Queue
 * time, creating or adding the folder when YA does not know it yet.
 */
export function useNewSessionProjectResolver({
  currentProjectSelection,
  lastSyncedProjectIdRef,
  onProjectChange,
  panel,
  projects,
  search,
  showToast,
  t,
  target: projectTarget,
}: {
  currentProjectSelection: Project | null;
  lastSyncedProjectIdRef: RefObject<string | null>;
  onProjectChange: ((projectId: string | null) => void) | undefined;
  panel: NewProjectPanel;
  projects: Project[];
  search: NewSessionProjectSearch;
  showToast: ReturnType<typeof useToastContext>["showToast"];
  t: ReturnType<typeof useI18n>["t"];
  target: NewProjectTarget;
}) {
  const { newProjectGitInit, setNewProjectOpen, setNewProjectEntry } = panel;
  const { setProjectInput } = search;
  const { newProjectBase, newProjectSubmission, projectCreationGitChoice } =
    projectTarget;
  return useCallback(
    async (
      trimmedProjectInput: string,
      ownsSubmission: () => boolean = () => true,
    ): Promise<string | null> => {
      // New project creates exactly one folder (the server refuses a
      // missing parent), with Git unless declined, and adds an existing
      // folder as it is.
      if (newProjectSubmission) {
        const added = await api.addProject(newProjectSubmission.path, {
          create: true,
          name: newProjectSubmission.name,
          ...(projectCreationGitChoice ? { gitInit: newProjectGitInit } : {}),
        });
        if (!ownsSubmission()) return null;
        const createdId = added.project.id ?? null;
        if (!createdId) return null;
        const path = added.project.path ?? newProjectSubmission.path;
        showToast(
          added.created
            ? t("newSessionProjectFolderCreated", { path })
            : t("newSessionProjectFolderExisting", { path }),
          "info",
        );
        setNewProjectOpen(false);
        setNewProjectEntry("");
        setProjectInput(path);
        lastSyncedProjectIdRef.current = createdId;
        onProjectChange?.(createdId);
        return createdId;
      }
      let resolvedProjectId =
        trimmedProjectInput &&
        currentProjectSelection?.path === trimmedProjectInput
          ? currentProjectSelection.id
          : (findProjectByInput(projects, trimmedProjectInput)?.id ?? null);

      if (trimmedProjectInput && !resolvedProjectId) {
        // A typed name is a folder under the base, made if missing; a typed
        // absolute path must already exist, as it always had to.
        const newFolder = !isAnchoredPath(trimmedProjectInput);
        const target = settlePathEntry(
          trimmedProjectInput,
          newProjectBase,
          projects,
        );
        const addProjectResult = newFolder
          ? await api.addProject(target.path, {
              create: true,
              name: target.name,
            })
          : await api.addProject(target.path);
        if (!ownsSubmission()) return null;
        resolvedProjectId = addProjectResult.project.id ?? null;
        if (!resolvedProjectId) return null;
        if (newFolder) {
          const path = addProjectResult.project.path ?? target.path;
          showToast(
            addProjectResult.created
              ? t("newSessionProjectFolderCreated", { path })
              : t("newSessionProjectFolderExisting", { path }),
            "info",
          );
        }
        lastSyncedProjectIdRef.current = resolvedProjectId;
        onProjectChange?.(resolvedProjectId);
      }

      return resolvedProjectId;
    },
    [
      currentProjectSelection,
      lastSyncedProjectIdRef,
      newProjectBase,
      newProjectGitInit,
      newProjectSubmission,
      onProjectChange,
      projectCreationGitChoice,
      projects,
      setNewProjectEntry,
      setNewProjectOpen,
      setProjectInput,
      showToast,
      t,
    ],
  );
}
