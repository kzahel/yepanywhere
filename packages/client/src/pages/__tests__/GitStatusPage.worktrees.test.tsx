import {
  type GitStatusInfo,
  type GitWorktreeSummary,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { resetRouteRetentionForTests } from "../../lib/routeRetention";
import { notifyReviewCommentsChanged } from "../../lib/reviewCommentsBus";
import { GitStatusPage } from "../GitStatusPage";

/** topics/source-control.md § Worktree switcher, with the real status hook. */
const mocks = vi.hoisted(() => ({
  getGitStatus: vi.fn(),
  useProjectWorktree: vi.fn(),
  listReviewComments: vi.fn(),
  getGlobalSessions: vi.fn(),
  commenting: false,
  browser: vi.fn(),
  defaultSession: vi.fn(),
  gitAction: vi.fn(),
  projects: [] as Array<{ id: string; name: string; path: string }>,
}));

vi.mock("../../api/client", () => ({
  api: {
    getGitStatus: mocks.getGitStatus,
    listReviewComments: mocks.listReviewComments,
    getGlobalSessions: mocks.getGlobalSessions,
    pullGit: mocks.gitAction,
    pushGit: mocks.gitAction,
    checkGitRemote: mocks.gitAction,
  },
}));
vi.mock("../WorkingTreeBrowser", async () => {
  const { ReviewCommentWindow } = await import("../ReviewCommentWindow");
  const { useSourceReviewDefaultSession } = await import(
    "../../contexts/SourceReviewDefaultSessionContext"
  );
  return {
    WorkingTreeBrowser: (props: { projectId: string }) => {
      mocks.browser(props.projectId);
      mocks.defaultSession(useSourceReviewDefaultSession()?.id);
      return (
        <>
          <div data-testid="tree">{props.projectId}</div>
          {mocks.commenting && (
            <ReviewCommentWindow
              projectId={props.projectId}
              anchorLabel="a.ts:1"
              snippet=""
              busy={false}
              error={null}
              onCancel={vi.fn()}
              onAddToReview={vi.fn()}
              defaultSession={null}
              onSubmit={vi.fn()}
              t={(key) => key}
            />
          )}
        </>
      );
    },
  };
});
vi.mock("../CommitBrowser", () => ({
  CommitBrowser: (props: {
    projectId: string;
    revisionHref: (sha: string) => string;
  }) => <a href={props.revisionHref("next")}>commits</a>,
}));
vi.mock("../../hooks/useProjectWorktree", async (original) => ({
  ...(await original<typeof import("../../hooks/useProjectWorktree")>()),
  useProjectWorktree: mocks.useProjectWorktree,
}));
vi.mock("../../hooks/useProjects", () => ({
  useProjects: () => ({
    projects: mocks.projects,
    loading: false,
    complete: true,
  }),
  useProject: (id: string) => ({
    project: mocks.projects.find((project) => project.id === id) ?? null,
  }),
}));
vi.mock("../../hooks/useVersion", () => ({
  useVersion: () => ({
    version: { capabilities: ["git-working-tree-sections"] },
  }),
}));
vi.mock("../../hooks/useServerSettings", () => ({
  useServerSettings: () => ({ settings: null }),
}));
vi.mock("../../contexts/GlossaryContext", () => ({
  GlossaryProjectBoundary: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../layouts", () => ({
  MainContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useNavigationLayout: () => ({ isWideScreen: true, openSidebar: vi.fn() }),
}));

const worktree = (
  projectId: string,
  branch: string | null,
): GitWorktreeSummary => ({
  projectId: projectId as GitWorktreeSummary["projectId"],
  path: `/work/${projectId}`,
  name: projectId,
  branch,
  isMain: projectId === "main",
});
const TREES = [
  worktree("main", "main"),
  worktree("fix", "fix-branch"),
  worktree("old", null),
];
let trees: Record<string, GitWorktreeSummary[] | undefined>;

function status(
  branch: string | null,
  worktrees?: GitWorktreeSummary[],
): GitStatusInfo {
  return {
    isGitRepo: true,
    branch,
    upstream: null,
    ahead: 0,
    behind: 0,
    isClean: true,
    files: [],
    recentCommits: [],
    ...(worktrees ? { worktrees } : {}),
  };
}

beforeEach(() => {
  localStorage.clear();
  resetRouteRetentionForTests();
  trees = { main: TREES, fix: TREES, old: TREES };
  mocks.commenting = false;
  mocks.projects = [
    { id: "main", name: "Main Project", path: "/work/main" },
    { id: "other", name: "Other Project", path: "/work/other" },
  ];
  mocks.getGitStatus.mockImplementation(async (id: string) => {
    if (!(id in trees))
      throw Object.assign(new Error("Project not found"), { status: 404 });
    return status(id, trees[id]);
  });
  mocks.listReviewComments.mockResolvedValue({
    comments: [],
    batches: [],
    pendingCount: 0,
  });
  mocks.useProjectWorktree.mockReturnValue({ files: [], generation: null });
});
afterEach(() => vi.clearAllMocks());

let navigate: ReturnType<typeof useNavigate>;
function Address() {
  navigate = useNavigate();
  return <div data-testid="address">{useLocation().search}</div>;
}
function open(search: string, state?: object) {
  return render(
    <I18nProvider>
      <MemoryRouter
        initialEntries={[
          { pathname: "/git-status", search: `?${search}`, state },
        ]}
      >
        <GitStatusPage />
        <Address />
      </MemoryRouter>
    </I18nProvider>,
  );
}
const address = () =>
  Object.fromEntries(
    new URLSearchParams(screen.getByTestId("address").textContent!),
  );
const shows = (id: string) =>
  waitFor(() => expect(screen.getByTestId("tree").textContent).toBe(id));
const switcher = () => screen.queryByTestId("source-worktree-selector");
const picker = () => screen.getByTitle("Change project").textContent;
/** Coming back to the window reads the status again. */
function returnToPage() {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  fireEvent.blur(window);
  focus.mockReturnValue(true);
  fireEvent.focus(window);
}
function choose(name: RegExp) {
  fireEvent.click(switcher()!);
  fireEvent.click(screen.getByRole("menuitemradio", { name }));
}

it.each([
  ["an older server or a single checkout", undefined],
  ["one tree", [worktree("main", "main")]],
])("adds nothing to the header for %s", async (_what, worktrees) => {
  trees = { main: worktrees };
  open("projectId=main");
  await shows("main");
  expect(switcher()).toBeNull();
});

it("reads the chosen worktree and keeps the project selected", async () => {
  open("projectId=main&worktreeFile=a.ts");
  await shows("main");
  expect(switcher()!.textContent).toBe("Main checkout");
  fireEvent.click(switcher()!);
  expect(
    screen.getAllByRole("menuitemradio").map((item) => item.textContent),
  ).toEqual(["●Main checkoutmain", "fixfix-branch", "old(detached HEAD)"]);
  fireEvent.click(screen.getByRole("menuitemradio", { name: /^fix/ }));

  // The switcher does not blink out while the other tree loads.
  expect(switcher()).not.toBeNull();
  await shows("fix");
  // The file belonged to the tree left behind.
  expect(address()).toEqual({ projectId: "main", worktree: "fix" });
  expect(picker()).toBe("Main Project");
  expect(switcher()!.textContent).toBe("fix");
  expect(switcher()!.dataset.tooltip ?? switcher()!.title).toBe("/work/fix");
  expect(mocks.useProjectWorktree.mock.lastCall![0]).toBe("fix");
  expect(mocks.listReviewComments).toHaveBeenLastCalledWith("fix");

  choose(/^Main checkout/);
  await shows("main");
  expect(address()).toEqual({ projectId: "main" });
});

it("links commits to the worktree beside its project", async () => {
  open("projectId=main&worktree=fix&history=1");
  const link = await screen.findByRole("link", { name: "commits" });
  const url = new URL(link.getAttribute("href")!, "http://host");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    projectId: "main",
    worktree: "fix",
    rev: "next",
  });
});

it("finds the project of an address that names a worktree", async () => {
  open("projectId=fix&worktreeFile=a.ts");
  await shows("fix");
  await waitFor(() =>
    expect(address()).toEqual({
      projectId: "main",
      worktree: "fix",
      worktreeFile: "a.ts",
    }),
  );
  expect(picker()).toBe("Main Project");
});

it("leaves a worktree that has its own card selected as itself", async () => {
  mocks.projects.push({ id: "fix", name: "Fix Project", path: "/work/fix" });
  open("projectId=fix");
  await shows("fix");
  expect(address()).toEqual({ projectId: "fix" });
  expect(picker()).toBe("Fix Project");
  expect(switcher()!.textContent).toBe("fix");
});

it("keeps that project selected while it shows another tree", async () => {
  mocks.projects.push({ id: "fix", name: "Fix Project", path: "/work/fix" });
  open("projectId=fix");
  await shows("fix");
  for (const [name, id] of [
    [/^old/, "old"],
    [/^Main checkout/, "main"],
  ] as const) {
    choose(name);
    await shows(id);
    expect(address()).toEqual({ projectId: "fix", worktree: id });
    expect(picker()).toBe("Fix Project");
  }
  choose(/^fix/);
  await shows("fix");
  expect(address()).toEqual({ projectId: "fix" });
});

it("takes an empty worktree in the address for none", async () => {
  mocks.projects.push({ id: "fix", name: "Fix Project", path: "/work/fix" });
  open("projectId=fix&worktree=");
  await shows("fix");
  expect(address().projectId).toBe("fix");
  expect(picker()).toBe("Fix Project");
});

it.each([
  ["no worktrees", undefined],
  ["worktrees of its own", [worktree("fix", "x"), worktree("old", "y")]],
])(
  "never shows a folder that is now a repository with %s under this project",
  async (_what, worktrees) => {
    trees.fix = worktrees;
    open("projectId=main&worktree=fix&rev=abc");
    await shows("main");
    expect(address()).toEqual({ projectId: "main" });
    expect(screen.getByRole("status").textContent).toContain(
      "Showing the project's folder.",
    );
    // Neither its files nor its live updates were asked for.
    expect(mocks.browser).not.toHaveBeenCalledWith("fix");
    for (const [id, , enabled] of mocks.useProjectWorktree.mock.calls)
      expect(id === "fix" && enabled).toBe(false);
  },
);

it("names the project a folder belongs to now", async () => {
  trees.fix = [
    worktree("fix", "x"),
    { ...worktree("other", "y"), isMain: true },
  ];
  open("projectId=main&worktree=fix");
  await shows("fix");
  await waitFor(() =>
    expect(address()).toEqual({ projectId: "other", worktree: "fix" }),
  );
  expect(picker()).toBe("Other Project");
});

it("drops a removed worktree from the list of a project seen before", async () => {
  open("projectId=main");
  await shows("main");
  choose(/^old/);
  await shows("old");
  delete trees.fix;
  trees.main = trees.old = [TREES[0]!, TREES[2]!];
  choose(/^fix/);
  await shows("main");
  fireEvent.click(switcher()!);
  await waitFor(() =>
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(2),
  );
  expect(screen.getByRole("status").textContent).toContain("was removed");
});

it("leaves the notice behind with the project it was about", async () => {
  trees.other = undefined;
  open("projectId=main&worktree=removed");
  await shows("main");
  expect(screen.getByRole("status")).toBeTruthy();
  act(() => void navigate("/git-status?projectId=other"));
  await shows("other");
  expect(screen.queryByRole("status")).toBeNull();
  act(() => void navigate(-1));
  await shows("main");
  expect(screen.queryByRole("status")).toBeNull();
});

it("offers a review the project's sessions that run in the tree shown", async () => {
  const fix = toUrlProjectId("/work/fix");
  trees[fix] = trees.main = [TREES[0]!, { ...TREES[1]!, projectId: fix }];
  mocks.commenting = true;
  mocks.getGlobalSessions.mockResolvedValue({
    sessions: [session("in-main"), session("in-fix", "/work/fix")],
    hasMore: false,
  });

  open(`projectId=main&worktree=${fix}`);
  await shows(fix);
  await waitFor(() =>
    expect(offered()).toEqual(["sourceReviewTargetNew", "in-fix · claude"]),
  );
  choose(/^Main checkout/);
  await shows("main");
  await waitFor(() =>
    expect(offered()).toEqual(["sourceReviewTargetNew", "in-main · claude"]),
  );
  for (const [query] of mocks.getGlobalSessions.mock.calls)
    expect(query.project).toBe("main");
});

const session = (id: string, worktreePath?: string) => ({
  id,
  title: id,
  projectId: "main",
  provider: "claude",
  ...(worktreePath ? { worktreePath } : {}),
});
const offered = () =>
  screen.getAllByRole("option").map((option) => option.textContent);

it("offers the main checkout's sessions beside a worktree with its own card", async () => {
  mocks.projects.push({ id: "fix", name: "Fix Project", path: "/work/fix" });
  mocks.commenting = true;
  mocks.getGlobalSessions.mockImplementation(async ({ project }) => ({
    sessions:
      project === "main"
        ? [session("in-main"), session("in-old", "/work/old")]
        : [session("in-fix")],
    hasMore: false,
  }));
  const old = toUrlProjectId("/work/old");
  trees.main =
    trees.fix =
    trees[old] =
      [TREES[0]!, TREES[1]!, { ...TREES[2]!, projectId: old }];

  open("projectId=fix");
  await shows("fix");
  await waitFor(() =>
    expect(offered()).toEqual(["sourceReviewTargetNew", "in-fix · claude"]),
  );
  for (const [name, id, expected] of [
    [/^Main checkout/, "main", "in-main"],
    // Without a card of its own, a tree's sessions are listed under main.
    [/^old/, old, "in-old"],
    [/^fix/, "fix", "in-fix"],
  ] as const) {
    choose(name);
    await shows(id);
    await waitFor(() =>
      expect(offered()).toEqual([
        "sourceReviewTargetNew",
        `${expected} · claude`,
      ]),
    );
    expect(picker()).toBe("Fix Project");
  }
});

it("leaves the session that opened the page behind with its tree", async () => {
  open("projectId=main", {
    defaultSession: {
      projectId: "main",
      id: "in-main",
      title: "Opener",
      newSession: { provider: "claude" },
    },
  });
  await shows("main");
  expect(mocks.defaultSession).toHaveBeenLastCalledWith("in-main");
  choose(/^fix/);
  await shows("fix");
  expect(mocks.defaultSession).toHaveBeenLastCalledWith(undefined);
});

const GIT_ACTIONS = ["Pull", "Push", "Check remote"];
const blocked = () =>
  GIT_ACTIONS.map(
    (name) =>
      (
        screen.getByRole("button", {
          name: new RegExp(`^${name}`),
        }) as HTMLButtonElement
      ).disabled,
  );

it("acts on a worktree seen before only once it is read again", async () => {
  mocks.commenting = true;
  mocks.getGlobalSessions.mockResolvedValue({ sessions: [], hasMore: false });
  open("projectId=main&worktree=fix");
  await shows("fix");
  await waitFor(() => expect(blocked()).toEqual([false, false, false]));
  choose(/^Main checkout/);
  await shows("main");
  // The project's own folder is itself, whatever it holds.
  expect(blocked()).toEqual([false, false, false]);

  const answers: Array<{
    resolve: (status: GitStatusInfo) => void;
    reject: (error: Error) => void;
  }> = [];
  mocks.getGitStatus.mockImplementation(
    () => new Promise((resolve, reject) => answers.push({ resolve, reject })),
  );
  const submit = () =>
    screen.getByRole("button", {
      name: "sourceReviewSubmitComment",
    }) as HTMLButtonElement;
  const comment = () =>
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });

  choose(/^fix/);
  await shows("fix");
  comment();
  expect(blocked()).toEqual([true, true, true]);
  expect(submit().disabled).toBe(true);
  await waitFor(() => expect(answers).toHaveLength(1));
  // A failed read leaves the old status up, and says nothing about the folder.
  await act(async () => answers[0]!.reject(new Error("offline")));
  expect(screen.getByTestId("tree").textContent).toBe("fix");
  expect(blocked()).toEqual([true, true, true]);

  returnToPage();
  await waitFor(() => expect(answers).toHaveLength(2));
  await act(async () => answers[1]!.resolve(status("fix", TREES)));
  expect(blocked()).toEqual([false, false, false]);
  expect(submit().disabled).toBe(false);
});

it("never acts on a worktree seen before that is another repository now", async () => {
  open("projectId=main&worktree=fix");
  await shows("fix");
  choose(/^Main checkout/);
  await shows("main");
  let answer!: (status: GitStatusInfo) => void;
  mocks.getGitStatus.mockImplementation((id: string) =>
    id === "fix"
      ? new Promise((resolve) => {
          answer = resolve;
        })
      : Promise.resolve(status(id, TREES)),
  );
  choose(/^fix/);
  await shows("fix");
  expect(blocked()).toEqual([true, true, true]);
  for (const name of GIT_ACTIONS)
    fireEvent.click(
      screen.getByRole("button", { name: new RegExp(`^${name}`) }),
    );
  await act(async () => answer(status("elsewhere")));
  await shows("main");
  expect(address()).toEqual({ projectId: "main" });
  expect(mocks.gitAction).not.toHaveBeenCalled();
});

it("keeps one tree's reviews out of the next one's destination", async () => {
  const fix = toUrlProjectId("/work/fix");
  trees[fix] = trees.main = [TREES[0]!, { ...TREES[1]!, projectId: fix }];
  mocks.getGlobalSessions.mockResolvedValue({
    sessions: [session("in-main"), session("in-fix", "/work/fix")],
    hasMore: false,
  });
  const reviews = (targetSessionId: string) => ({
    comments: [{ id: "c", status: "pending" }],
    batches: [{ targetSessionId }],
  });
  const answers: Record<string, Array<(value: unknown) => void>> = {
    main: [],
    [fix]: [],
  };
  mocks.listReviewComments.mockImplementation(
    (id: string) =>
      new Promise((resolve) => {
        answers[id]!.push(resolve);
      }),
  );
  const pending = () =>
    screen.getByRole("tab", { name: /Pending Comments/ }).textContent;

  open("projectId=main");
  await shows("main");
  await act(async () => answers.main![0]!(reviews("in-main")));
  expect(pending()).toContain("1");
  act(() => notifyReviewCommentsChanged("main"));
  choose(/^fix/);
  await shows(fix);
  // Neither what main had, nor what it answers late, belongs to this tree.
  expect(pending()).not.toContain("1");
  await act(async () => answers[fix]![0]!(reviews("in-fix")));
  expect(pending()).toContain("1");
  await act(async () => answers.main![1]!({ comments: [], batches: [] }));
  expect(pending()).toContain("1");
});

it("returns to the main checkout when the worktree is gone", async () => {
  open("projectId=main&worktree=removed&rev=abc");
  await shows("main");
  expect(address()).toEqual({ projectId: "main" });
  expect(screen.getByRole("status").textContent).toContain(
    "That worktree was removed",
  );
});

it("leaves a worktree that is removed while it is shown", async () => {
  open("projectId=main&worktree=fix");
  await shows("fix");
  delete trees.fix;
  trees.main = [TREES[0]!, TREES[2]!];
  returnToPage();
  await shows("main");
  expect(address()).toEqual({ projectId: "main" });

  // Once it is back it can be chosen again.
  trees = { main: TREES, fix: TREES, old: TREES };
  fireEvent.blur(window);
  choose(/^old/);
  await shows("old");
  choose(/^fix/);
  await shows("fix");
  expect(screen.queryByText(/That worktree was removed/)).toBeNull();
});
