import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { I18nProvider } from "../../i18n";
import { SessionWorktreeBadge } from "../SessionWorktreeBadge";

afterEach(cleanup);

function renderBadge(
  worktreePath: string | undefined,
  projectPath = "/work/project",
) {
  const { container } = render(
    <I18nProvider>
      <SessionWorktreeBadge
        worktreePath={worktreePath}
        projectPath={projectPath}
      />
    </I18nProvider>,
  );
  return container;
}

it("names the worktree and gives its full path as the tooltip", () => {
  renderBadge("/work/project-feature");
  const badge = screen.getByRole("img", {
    name: "Git worktree: /work/project-feature",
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
  // A project below the repository root.
  ["/work/project-feature/packages/app", "/work/project/packages/app"],
  // Tools that keep each worktree in a folder of its own.
  ["/tmp/project-feature/project", "/work/project"],
  ["C:\\work\\project-feature\\app", "C:\\work\\project\\app"],
  // Windows folder names are the same in any case.
  ["c:\\work\\project-feature\\App", "C:/Work/Project/app"],
])("names what tells %s from its project", (worktreePath, projectPath) => {
  renderBadge(worktreePath, projectPath);
  expect(screen.getByRole("img").textContent).toBe("project-feature");
});
