import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { projectDisplayPath } from "../lib/newSessionProjects";
import type { Project } from "../types";
import type { NewProjectPanel } from "./useNewProjectPanel";
import type { NewSessionProjectSearch } from "./useNewSessionProjectSearch";

/**
 * The New Session project chooser's behavior: opening and closing its list
 * and the New project panel, choosing a project or none, and keeping the
 * search text in step with the project the route names.
 */
export function useNewSessionProjectChooser({
  projectId,
  selectedProject,
  onProjectChange,
  search,
  panel,
}: {
  projectId: string | undefined;
  selectedProject: Project | null | undefined;
  onProjectChange: ((projectId: string | null) => void) | undefined;
  search: NewSessionProjectSearch;
  panel: NewProjectPanel;
}) {
  const {
    requestedProjectPath,
    setProjectInput,
    normalizedProjectInput,
    activeProjectSearchQuery,
    exactProjectMatch,
    hasCustomProjectPath,
  } = search;
  const { newProjectOpen, setNewProjectOpen, setNewProjectEntry } = panel;
  const [isProjectChooserExpanded, setIsProjectChooserExpanded] =
    useState(false);
  const projectChooserRef = useRef<HTMLDivElement>(null);
  const projectInputRef = useRef<HTMLInputElement>(null);
  const lastSyncedProjectIdRef = useRef<string | null>(null);
  const handleProjectOptionSelect = useCallback(
    (project: Project) => {
      setProjectInput(projectDisplayPath(project));
      lastSyncedProjectIdRef.current = project.id;
      onProjectChange?.(project.id);
      setNewProjectOpen(false);
      setIsProjectChooserExpanded(false);
    },
    [onProjectChange, setNewProjectOpen, setProjectInput],
  );

  const handleDetachedProject = useCallback(() => {
    setProjectInput("");
    lastSyncedProjectIdRef.current = null;
    onProjectChange?.(null);
    setNewProjectOpen(false);
    setIsProjectChooserExpanded(false);
  }, [onProjectChange, setNewProjectOpen, setProjectInput]);

  const newProjectEntryRef = useRef<HTMLInputElement>(null);
  // The button opens the panel to be typed into; a creation restored after a
  // reload opens it without taking focus from the composer.
  const focusNewProjectEntryRef = useRef(false);
  useEffect(() => {
    if (!newProjectOpen || !focusNewProjectEntryRef.current) return;
    focusNewProjectEntryRef.current = false;
    newProjectEntryRef.current?.focus();
  }, [newProjectOpen]);
  // Opening carries an unmatched typed path into the panel's own field and
  // returns the search box to the selection it was replacing. Closing keeps
  // the entry and choice for reopening.
  const toggleNewProject = useCallback(() => {
    if (newProjectOpen) {
      setNewProjectOpen(false);
      return;
    }
    if (hasCustomProjectPath) {
      setNewProjectEntry(activeProjectSearchQuery);
      setProjectInput(selectedProject?.path ?? "");
    }
    setIsProjectChooserExpanded(false);
    focusNewProjectEntryRef.current = true;
    setNewProjectOpen(true);
  }, [
    activeProjectSearchQuery,
    hasCustomProjectPath,
    newProjectOpen,
    selectedProject?.path,
    setNewProjectEntry,
    setNewProjectOpen,
    setProjectInput,
  ]);

  // A layout effect, so the field is filled before any key can start the
  // session: an empty field would start it detached.
  useLayoutEffect(() => {
    const nextProjectId = projectId ?? null;
    if (lastSyncedProjectIdRef.current === nextProjectId) {
      return;
    }
    // URL identity is display intent; only a server row authorizes launch.
    if (nextProjectId && !selectedProject) {
      setProjectInput((prev) => prev || requestedProjectPath);
      return;
    }

    lastSyncedProjectIdRef.current = nextProjectId;
    setProjectInput((prev) =>
      !prev || prev === requestedProjectPath
        ? (projectDisplayPath(selectedProject) ?? "")
        : prev,
    );
  }, [projectId, requestedProjectPath, selectedProject, setProjectInput]);

  useEffect(() => {
    if (!isProjectChooserExpanded) return;

    const closeIfOutsideProjectChooser = (target: EventTarget | null) => {
      if (!(target instanceof Node)) return;
      const projectChooser = projectChooserRef.current;
      if (projectChooser && !projectChooser.contains(target)) {
        setIsProjectChooserExpanded(false);
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      closeIfOutsideProjectChooser(event.target);
    };

    const handleFocusIn = (event: FocusEvent) => {
      closeIfOutsideProjectChooser(event.target);
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("focusin", handleFocusIn, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("focusin", handleFocusIn, true);
    };
  }, [isProjectChooserExpanded]);

  const handleProjectInputKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (exactProjectMatch) {
          handleProjectOptionSelect(exactProjectMatch);
        } else if (normalizedProjectInput) {
          setIsProjectChooserExpanded(false);
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        setIsProjectChooserExpanded(false);
      }
    },
    [exactProjectMatch, handleProjectOptionSelect, normalizedProjectInput],
  );
  return {
    isProjectChooserExpanded,
    setIsProjectChooserExpanded,
    projectChooserRef,
    projectInputRef,
    newProjectEntryRef,
    lastSyncedProjectIdRef,
    handleProjectOptionSelect,
    handleDetachedProject,
    toggleNewProject,
    handleProjectInputKeyDown,
  };
}

export type NewSessionProjectChooserState = ReturnType<
  typeof useNewSessionProjectChooser
>;
