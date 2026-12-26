import { toUrlProjectId } from "@yep-anywhere/shared";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import { I18nProvider } from "../../i18n";
import { PublicShareProvider } from "../../contexts/PublicShareContext";
import { SessionWorktreeBadge } from "../SessionWorktreeBadge";

afterEach(cleanup);

function renderBadge(
  worktreePath: string | undefined,
  projectPath = "/work/project",
) {
  const { container } = render(
    <I18nProvider>
      <MemoryRouter>
        <SessionWorktreeBadge
          worktreePath={worktreePath}
          projectId={toUrlProjectId(projectPath)}
          projectPath={projectPath}
        />
      </MemoryRouter>
    </I18nProvider>,
  );
  return container;
}

it("names the worktree and opens it in Source Control", () => {
  renderBadge("/work/project-feature");
  const badge = screen.getByRole("link", {
    name: /^Git worktree: \/work\/project-feature\./,
  });
  const url = new URL(badge.getAttribute("href")!, "http://host");
  expect(url.pathname).toBe("/git-status");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    projectId: toUrlProjectId("/work/project"),
    worktree: toUrlProjectId("/work/project-feature"),
  });
  expect(badge.textContent).toBe("project-feature");
  expect(badge.dataset.tooltip ?? badge.title).toContain(
    "/work/project-feature",
  );
});

it("shows nothing for a session in the project's own folder", () => {
  expect(renderBadge(undefined).childElementCount).toBe(0);
});

it.each([
  ["on a shared page", "project", true],
  ["without a project", "", false],
])("only names the worktree %s", (_where, projectId, shared) => {
  const badge = (
    <SessionWorktreeBadge
      worktreePath="/work/project-feature"
      projectId={projectId}
      projectPath="/work/project"
    />
  );
  render(
    <I18nProvider>
      <MemoryRouter>
        {shared ? (
          <PublicShareProvider
            value={{
              projectId,
              relayUrl: "wss://relay.example",
              relayUsername: "host",
              secret: "secret",
            }}
          >
            {badge}
          </PublicShareProvider>
        ) : (
          badge
        )}
      </MemoryRouter>
    </I18nProvider>,
  );
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.getByText("project-feature")).toBeTruthy();
});

it.each([
  // A project below the repository root.
  ["/work/project-feature/packages/app", "/work/project/packages/app"],
  // Tools that keep each worktree in a folder of its own.
  ["/tmp/project-feature/project", "/work/project"],
  ["C:\\work\\project-feature\\app", "C:\\work\\project\\app"],
  // Windows folder names are the same in any case.
  ["c:\\work\\project-feature\\App", "C:/Work/Project/app"],
])("names what tells %s from its project", (worktreePath, projectPath) => {
  renderBadge(worktreePath, projectPath);
  expect(screen.getByRole("link").textContent).toBe("project-feature");
});
