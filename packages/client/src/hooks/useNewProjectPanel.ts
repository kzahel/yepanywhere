import {
  type ActingPrincipal,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { TemplateCreationRequest } from "../api/projectTemplatesClient";
import { templateChoiceKey } from "../components/TemplateProjectForm";
import { newProjectBaseFor, settlePathEntry } from "../lib/newProjectPath";
import { UI_KEYS } from "../lib/storageKeys";
import type { Project } from "../types";
import type { NewSessionProjectSearch } from "./useNewSessionProjectSearch";
import { useProjectTemplateChoices } from "./useProjectTemplateChoices";
import type { useVersion } from "./useVersion";

/** The New project palette choice that starts from a plain folder. */
export const EMPTY_FOLDER_CHOICE = "empty-folder";

/**
 * What the New project panel holds. New project starts a folder YA has not
 * seen, from the explicit panel or from an unmatched path typed into the
 * project search (topics/project-names.md § New project).
 */
export function useNewProjectPanel() {
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectEntry, setNewProjectEntry] = useState("");
  const [newProjectChoice, setNewProjectChoice] =
    useState<string>(EMPTY_FOLDER_CHOICE);
  const [newProjectGitInit, setNewProjectGitInit] = useState(
    () => localStorage.getItem(UI_KEYS.newProjectGitInit) !== "false",
  );
  const {
    choices: templateChoices,
    error: templateError,
    emptyMessageKey,
  } = useProjectTemplateChoices(newProjectOpen);
  const [templateProjectBusy, setTemplateProjectBusy] = useState(false);
  const handleTemplateBusyChange = useCallback((busy: boolean) => {
    setTemplateProjectBusy(busy);
    if (busy) setNewProjectOpen(true);
  }, []);
  const handleTemplateRecovered = useCallback(
    (request: TemplateCreationRequest) => {
      setNewProjectOpen(true);
      setNewProjectEntry(request.path);
      setNewProjectChoice(`${request.sourceId}/${request.templateId}`);
    },
    [],
  );
  return {
    newProjectOpen,
    setNewProjectOpen,
    newProjectEntry,
    setNewProjectEntry,
    newProjectChoice,
    setNewProjectChoice,
    newProjectGitInit,
    setNewProjectGitInit,
    templateChoices,
    templateError,
    emptyMessageKey,
    templateProjectBusy,
    handleTemplateBusyChange,
    handleTemplateRecovered,
  };
}

export type NewProjectPanel = ReturnType<typeof useNewProjectPanel>;

/**
 * Where the New project panel's entry settles, what that folder holds, and
 * what Start may therefore do there.
 */
export function useNewProjectTarget({
  panel,
  search,
  available,
  principal,
  projects,
  versionInfo,
}: {
  panel: NewProjectPanel;
  search: NewSessionProjectSearch;
  /** False for a launch or a fixed project, which never start a new one. */
  available: boolean;
  principal: ActingPrincipal;
  projects: Project[];
  versionInfo: ReturnType<typeof useVersion>["version"];
}) {
  const {
    newProjectOpen,
    newProjectEntry,
    newProjectChoice,
    newProjectGitInit,
    templateChoices,
  } = panel;
  const { activeProjectSearchQuery, hasCustomProjectPath } = search;
  // A typed name or relative path names a folder under the base, created on
  // start if missing (topics/project-names.md § Paths from names).
  const newProjectBase = newProjectBaseFor(principal);
  // The New project panel replaces the selection with a project to start: it
  // is open from its button, or shown for a typed path that matches nothing,
  // in which case the search box is its path field.
  const newProjectPanelShown =
    available && (newProjectOpen || hasCustomProjectPath);
  const newProjectTypedEntry = newProjectOpen
    ? newProjectEntry
    : activeProjectSearchQuery;
  const newProjectTarget = useMemo(
    () =>
      newProjectPanelShown && newProjectTypedEntry.trim()
        ? settlePathEntry(newProjectTypedEntry, newProjectBase, projects)
        : null,
    [newProjectPanelShown, newProjectTypedEntry, newProjectBase, projects],
  );
  // What the settled path holds decides what Start can do there: a folder
  // with content is added as it is, so it offers no starting point or Git
  // choice. The last answer stands while the next path is checked, so typing
  // does not flash the palette away and back.
  const newProjectProbePath =
    newProjectPanelShown &&
    serverHasCapability(
      versionInfo,
      SERVER_CAPABILITIES.projectFolderState.name,
    )
      ? (newProjectTarget?.path ?? "")
      : "";
  const [newProjectFolder, setNewProjectFolder] = useState<
    "missing" | "empty" | "contents" | "file" | null
  >(null);
  useEffect(() => {
    if (!newProjectProbePath) {
      setNewProjectFolder(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .getProjectFolderState(newProjectProbePath)
        .then((result) => {
          if (!cancelled) setNewProjectFolder(result.state);
        })
        .catch(() => {
          if (!cancelled) setNewProjectFolder(null);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [newProjectProbePath]);
  const newProjectFolderState = newProjectProbePath ? newProjectFolder : null;
  const newProjectOffersStart =
    newProjectFolderState !== "contents" && newProjectFolderState !== "file";
  const newProjectTemplates = templateChoices?.enabled
    ? templateChoices.templates
    : [];
  const newProjectTemplate =
    newProjectPanelShown && newProjectOffersStart
      ? newProjectTemplates.find(
          (template) => templateChoiceKey(template) === newProjectChoice,
        )
      : undefined;
  // A template project is made by its own Create & prepare action, so the
  // ordinary start waits while one is chosen.
  const creatingTemplateProject = newProjectTemplate !== undefined;
  const newProjectSubmission =
    newProjectPanelShown && !newProjectTemplate && newProjectTarget?.path
      ? newProjectTarget
      : null;
  const startActionKey = !newProjectSubmission
    ? "newSessionStartAction"
    : newProjectFolderState === "contents"
      ? "newSessionAddAndStartAction"
      : "newSessionCreateAndStartAction";
  const projectCreationGitChoice = serverHasCapability(
    versionInfo,
    SERVER_CAPABILITIES.projectCreationGitChoice.name,
  );
  const newProjectInitializesGit =
    !projectCreationGitChoice || newProjectGitInit;
  return {
    newProjectBase,
    newProjectPanelShown,
    newProjectTarget,
    newProjectFolderState,
    newProjectOffersStart,
    newProjectTemplates,
    newProjectTemplate,
    creatingTemplateProject,
    newProjectSubmission,
    startActionKey,
    projectCreationGitChoice,
    newProjectInitializesGit,
  } as const;
}

export type NewProjectTarget = ReturnType<typeof useNewProjectTarget>;
