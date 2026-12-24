// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { FilePage } from "../FilePage";

vi.mock("../../components/LinkedFileViewer", () => ({
  LinkedFileViewer: ({ filePath }: { filePath: string }) => (
    <output>{filePath}</output>
  ),
}));
vi.mock("../../contexts/GlossaryContext", () => ({
  GlossaryProjectBoundary: ({ children }: { children: React.ReactNode }) =>
    children,
}));
vi.mock("../../layouts", () => ({
  useNavigationLayout: () => ({ openSidebar: () => {} }),
}));

describe("FilePage", () => {
  afterEach(cleanup);

  // The server refuses a limited user any absolute path.
  it.each([
    ["/work/project/docs/a.md", "docs/a.md"],
    ["docs/a.md", "docs/a.md"],
    ["/work/other/a.md", "/work/other/a.md"],
    // A backslash is an ordinary character in a POSIX name.
    ["docs/a\\b.md", "docs/a\\b.md"],
    ["/work/project/docs/a\\b.md", "docs/a\\b.md"],
  ])("opens %s as %s", (path, expected) => {
    const url = `/projects/${toUrlProjectId("/work/project")}/file?path=${encodeURIComponent(path)}`;
    render(
      <I18nProvider>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="/projects/:projectId/file" element={<FilePage />} />
          </Routes>
        </MemoryRouter>
      </I18nProvider>,
    );
    expect(screen.getByRole("status").textContent).toBe(expected);
  });
});
