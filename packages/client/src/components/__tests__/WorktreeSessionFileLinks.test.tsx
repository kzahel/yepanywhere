import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  type GitFileProjectionManifest,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionMetadataProvider } from "../../contexts/SessionMetadataContext";
import { I18nProvider } from "../../i18n";
import { useLocalResourceClick } from "../LocalMediaModal";
import { SessionFilePathLink } from "../SessionFilePathLink";
import { FixedFontMathToggle } from "../ui/FixedFontMathToggle";

/**
 * A session that runs in a worktree but is listed under the main project, whose
 * checkout holds other bytes at the same relative path.
 */
const MAIN = "/work/project";
const TREE = "/work/project/.worktrees/feature";
const MAIN_ID = toUrlProjectId(MAIN);
const TREE_ID = toUrlProjectId(TREE);

function Session({
  children,
  projectPath = MAIN,
  worktreePath = TREE,
}: {
  children: ReactNode;
  projectPath?: string;
  worktreePath?: string;
}) {
  return (
    <I18nProvider>
      <SessionMetadataProvider
        projectId={toUrlProjectId(projectPath)}
        projectPath={projectPath}
        worktreePath={worktreePath}
        sessionId="session-1"
      >
        {children}
      </SessionMetadataProvider>
    </I18nProvider>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const viewer = (projectId: string, path: string) =>
  `/projects/${projectId}/file?path=${encodeURIComponent(path)}`;

it.each([
  ["a relative path", "src/a.ts", viewer(TREE_ID, "src/a.ts")],
  ["the worktree's own file", `${TREE}/src/a.ts`, viewer(TREE_ID, "src/a.ts")],
  // The worktree lies inside the checkout here, so the deeper folder decides.
  ["the main checkout's file", `${MAIN}/src/a.ts`, viewer(MAIN_ID, "src/a.ts")],
])("links %s to the file it names", (_what, filePath, href) => {
  render(
    <Session>
      <SessionFilePathLink
        filePath={filePath}
        showVersionControlLinks={false}
      />
    </Session>,
  );
  expect(screen.getByRole("link").getAttribute("href")).toBe(href);
});

it.each([
  // The two folders differ only by a backslash, which is no separator here.
  [
    "/work/repo",
    "/work/repo\\feature",
    "/work/repo/feature/a.ts",
    ["/work/repo", "feature/a.ts"],
  ],
  [
    "/work/repo",
    "/work/repo\\feature",
    "/work/repo\\feature/a.ts",
    ["/work/repo\\feature", "a.ts"],
  ],
  [
    "/work/repo",
    "/work/repo-feature",
    "/work/repo-feature/src/a\\b.ts",
    ["/work/repo-feature", "src/a\\b.ts"],
  ],
  [
    "/work/repo",
    "/work/repo-feature",
    "src/a\\b.ts",
    ["/work/repo-feature", "src/a\\b.ts"],
  ],
  [
    "C:\\work\\repo",
    "C:\\work\\repo-feature",
    "C:\\work\\repo\\src\\a.ts",
    ["C:\\work\\repo", "src/a.ts"],
  ],
  [
    "C:\\work\\repo",
    "C:\\work\\repo-feature",
    "src\\a.ts",
    ["C:\\work\\repo-feature", "src/a.ts"],
  ],
] as const)(
  "reads backslashes as the host does: %s with %s, naming %s",
  (projectPath, worktreePath, filePath, [folder, path]) => {
    render(
      <Session projectPath={projectPath} worktreePath={worktreePath}>
        <SessionFilePathLink
          filePath={filePath}
          showVersionControlLinks={false}
        />
      </Session>,
    );
    expect(screen.getByRole("link").getAttribute("href")).toBe(
      viewer(toUrlProjectId(folder), path),
    );
  },
);

it("opens the worktree's bytes and shows the worktree's changes", async () => {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json" },
    });
  const change = {
    path: "src/a.ts",
    status: "M",
    staged: false,
    linesAdded: 1,
    linesDeleted: 0,
  } as const;
  const requested: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname, searchParams } = new URL(
        String(input),
        window.location.href,
      );
      requested.push(pathname);
      if (pathname.endsWith("/git"))
        return json({
          isGitRepo: true,
          branch: "feature",
          upstream: null,
          ahead: 0,
          behind: 0,
          isClean: false,
          files: [change],
          recentCommits: [{ hash: "abc", shortHash: "abc" }],
        });
      if (pathname.endsWith("/file-projections"))
        return json({
          headSha: "abc",
          baseSha: "base",
          worktreeFiles: [change],
          cumulativeFiles: [change],
        } satisfies GitFileProjectionManifest);
      if (pathname.endsWith("/files"))
        return json({
          metadata: {
            path: searchParams.get("path"),
            size: 10,
            mimeType: "text/plain",
            isText: true,
          },
          content: pathname.includes(`/${TREE_ID}/`) ? "tree bytes" : "main",
          rawUrl: "",
        });
      return new Response("{}", { status: 404 });
    }),
  );

  render(
    <Session>
      <SessionFilePathLink filePath="src/a.ts" />
    </Session>,
  );
  fireEvent.click(screen.getByRole("link", { name: /a\.ts/ }));

  await screen.findByText("tree bytes");
  await waitFor(() =>
    expect(requested).toContain(
      `/api/projects/${TREE_ID}/git/file-projections`,
    ),
  );
  expect(requested.filter((path) => path.includes(`/${MAIN_ID}/`))).toEqual([]);
});

it("opens a rendered link in the folder that holds its file", () => {
  const { result } = renderHook(() => useLocalResourceClick(), {
    wrapper: ({ children }) => <Session>{children}</Session>,
  });
  const open = (path: string) => {
    const link = document.createElement("a");
    link.href = `/api/local-file?path=${encodeURIComponent(path)}`;
    link.dataset.yaResource = "local-file";
    link.dataset.yaPath = path;
    const { container, unmount } = render(
      // biome-ignore lint/a11y/useKeyWithClickEvents: stands in for rendered prose
      // biome-ignore lint/a11y/noStaticElementInteractions: stands in for rendered prose
      <div
        onClick={(event) => result.current.handleClick(event)}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: the server's own markup
        dangerouslySetInnerHTML={{ __html: link.outerHTML }}
      />,
    );
    fireEvent.click(container.querySelector("a")!);
    unmount();
    return result.current.projectFileModal;
  };
  expect(open(`${TREE}/docs/b.md`)).toMatchObject({
    projectId: TREE_ID,
    filePath: "docs/b.md",
  });
  expect(open(`${MAIN}/docs/b.md`)).toMatchObject({
    projectId: MAIN_ID,
    filePath: "docs/b.md",
  });
});

it("opens a file linked in fixed-font output in the folder that holds it", async () => {
  const requested: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      requested.push(new URL(String(input), window.location.href).pathname);
      return new Response("{}", { status: 404 });
    }),
  );
  const paths = ["src/a.ts", `${MAIN}/src/a.ts`];
  render(
    <Session>
      <FixedFontMathToggle
        sourceText={paths.join("\n")}
        projectPathLinks={paths.map((path) => ({ text: path, filePath: path }))}
        sourceView={<pre />}
        renderRenderedView={(html) => (
          <div
            // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by the component under test
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )}
      />
    </Session>,
  );
  for (const [index, projectId] of [TREE_ID, MAIN_ID].entries()) {
    requested.length = 0;
    fireEvent.click(screen.getAllByRole("link")[index]!);
    await waitFor(() =>
      expect(requested).toContain(`/api/projects/${projectId}/files`),
    );
  }
});

it.each([
  ["/work/repo", "/work/repo-feature", "src/a\\b.ts"],
  ["C:\\work\\repo", "C:\\work\\repo-feature", "src/a/b.ts"],
])(
  "reads backslashes in fixed-font Markdown links as the host does: %s",
  async (projectPath, worktreePath, path) => {
    const requested: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        requested.push(new URL(String(input), window.location.href));
        return new Response("{}", { status: 404 });
      }),
    );
    render(
      <Session projectPath={projectPath} worktreePath={worktreePath}>
        <FixedFontMathToggle
          sourceText={"See [the file](./src/a\\b.ts)"}
          sourceView={<pre />}
          renderRenderedView={(html) => (
            <div
              // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by the component under test
              dangerouslySetInnerHTML={{ __html: html }}
            />
          )}
        />
      </Session>,
    );
    const link = screen.getByRole("link", { name: "the file" });
    const treeId = toUrlProjectId(worktreePath);
    expect(link.getAttribute("href")).toBe(viewer(treeId, path));
    fireEvent.click(link);
    await waitFor(() =>
      expect(
        requested
          .filter(
            ({ pathname }) => pathname === `/api/projects/${treeId}/files`,
          )
          .map(({ searchParams }) => searchParams.get("path")),
      ).toEqual([path]),
    );
  },
);
