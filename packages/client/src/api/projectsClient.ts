import type {
  ProjectCaption,
  RetainedProjectCollectionState,
} from "@yep-anywhere/shared";
import type { Project } from "../types";
import { fetchJSON } from "./sourceApiFetch";

export interface ProjectsResponse {
  projects: Project[];
  catalog?: RetainedProjectCollectionState;
}

export function createProjectsApi(fetcher: typeof fetchJSON) {
  return {
    getProjects: (summaryMode?: "retained") =>
      fetcher<ProjectsResponse>(
        summaryMode ? "/projects?summaryMode=retained" : "/projects",
      ),
  };
}

export const projectsApi = createProjectsApi(fetchJSON);

export const projectManagementApi = {
  /**
   * Add a project by file path.
   * Validates the path exists on disk and returns project info.
   * Supports ~ for home directory and normalizes trailing slashes.
   */
  addProject: (
    path: string,
    options?: {
      create?: boolean;
      gitInit?: boolean;
      name?: string;
      codeName?: string;
    },
  ) =>
    fetchJSON<{ project: Project; created?: boolean }>("/projects", {
      method: "POST",
      // `create` is the caller's confirmed answer to a path that does not
      // exist yet; without it the server refuses a missing directory.
      // `gitInit: false` makes that folder without a repository; gated by
      // `project-creation-git-choice`.
      // `name` and `codeName` are the user's choices when they differ from
      // what the server would derive; gated by `project-names`.
      body: JSON.stringify({
        path,
        ...(options?.create ? { create: true } : {}),
        ...(options?.gitInit !== undefined ? { gitInit: options.gitInit } : {}),
        ...(options?.name ? { name: options.name } : {}),
        ...(options?.codeName ? { codeName: options.codeName } : {}),
      }),
    }),

  /**
   * What adding this path as a project would find. Gated by
   * `project-folder-state`.
   */
  getProjectFolderState: (path: string) =>
    fetchJSON<{
      path: string;
      state: "missing" | "empty" | "contents" | "file";
    }>(`/projects/folder-state?path=${encodeURIComponent(path)}`),

  updateProjectName: (projectId: string, name: string | null) =>
    fetchJSON<{ name: string }>(
      `/projects/${encodeURIComponent(projectId)}/name`,
      {
        method: "PATCH",
        body: JSON.stringify({ name }),
      },
    ),

  getProject: (projectId: string) =>
    fetchJSON<{ project: Project }>(`/projects/${projectId}`),

  updateProjectCodeName: (projectId: string, codeName: string) =>
    fetchJSON<{
      assignments: Array<{ projectId: string; codeName: string }>;
    }>(`/projects/${encodeURIComponent(projectId)}/code-name`, {
      method: "PATCH",
      body: JSON.stringify({ codeName }),
    }),

  updateProjectCaption: (projectId: string, caption: string | null) =>
    fetchJSON<{ caption?: ProjectCaption }>(
      `/projects/${encodeURIComponent(projectId)}/caption`,
      {
        method: "PATCH",
        body: JSON.stringify({ caption }),
      },
    ),

  deleteProject: (projectId: string) =>
    fetchJSON<{ removed: boolean; projectId: string; path: string }>(
      `/projects/${projectId}`,
      {
        method: "DELETE",
      },
    ),
};
