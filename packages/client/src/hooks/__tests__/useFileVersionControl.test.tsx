import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import type {
  GitFileProjectionManifest,
  GitStatusInfo,
} from "@yep-anywhere/shared";
import {
  GIT_LIVE_WORKTREE_SETTING_CAPABILITY,
  GIT_WORKING_TREE_SECTIONS_CAPABILITY,
} from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileVersionControlLinks } from "../../components/FilePathLink";
import { PublicShareProvider } from "../../contexts/PublicShareContext";
import { I18nProvider } from "../../i18n";
import { resetClientQueryControllerForTests } from "../../lib/clientQueryController";
import {
  asClientSummarySourceKey,
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  resetClientSummaryStoreForTests,
} from "../../lib/clientSummaryStore";
import {
  resetRouteRetentionForTests,
  writeRouteRetention,
} from "../../lib/routeRetention";
import type { YaSourceRuntime } from "../../lib/sourceRuntimeTypes";
import { SourceRuntimeProvider } from "../../lib/sourceRuntimeReact";
import { FakeSourceTransport } from "../../lib/transport";
import { useFileVersionControl } from "../useFileVersionControl";
import { resetVersionSnapshotsForTests, useVersion } from "../useVersion";

const mocks = vi.hoisted(() => ({
  getGitFileProjections: vi.fn(),
  getGitStatus: vi.fn(),
  getVersion: vi.fn(),
}));

vi.mock("../../api/client", () => ({
  api: {
    getGitFileProjections: mocks.getGitFileProjections,
    getGitStatus: mocks.getGitStatus,
    getVersion: mocks.getVersion,
  },
}));
vi.mock("../../lib/connection", () => ({
  isRemoteClient: () => false,
}));
vi.mock("../../contexts/RemoteConnectionContext", () => ({
  useOptionalRemoteConnection: () => null,
}));

const STATUS: GitStatusInfo = {
  isGitRepo: true,
  branch: "main",
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  isClean: false,
  files: [
    {
      path: "src/worktree.ts",
      status: "M",
      staged: false,
      linesAdded: 1,
      linesDeleted: 0,
    },
  ],
  recentCommits: [
    {
      hash: "head-sha",
      shortHash: "head",
      subject: "head",
      authorName: "Test",
      authorDate: "2026-08-10T00:00:00.000Z",
    },
  ],
  checkedRemoteAt: null,
};

const MANIFEST: GitFileProjectionManifest = {
  headSha: "head-sha",
  baseSha: "parent-sha",
  worktreeFiles: [STATUS.files[0]!],
  cumulativeFiles: [
    {
      path: "src/committed.ts",
      status: "M",
      staged: false,
      linesAdded: 2,
      linesDeleted: 1,
    },
  ],
};

function useSubject(path: string) {
  useVersion();
  return useFileVersionControl("project-a", path);
}

function VersionLinksFixture({ count }: { count: number }) {
  useVersion();
  return (
    <I18nProvider>
      {Array.from({ length: count }, (_, index) => (
        <FileVersionControlLinks
          key={index}
          filePath="src/worktree.ts"
          projectId="project-a"
        />
      ))}
    </I18nProvider>
  );
}

function createRuntime(transport: FakeSourceTransport): YaSourceRuntime {
  return {
    sourceKey: asClientSummarySourceKey("test:file-version-control"),
    transport,
    api: {} as YaSourceRuntime["api"],
    summary: {} as YaSourceRuntime["summary"],
    sessionDetails: {} as YaSourceRuntime["sessionDetails"],
  };
}

function createWrapper(runtime: YaSourceRuntime) {
  return function TestSourceRuntimeProvider({
    children,
  }: {
    children: ReactNode;
  }) {
    return (
      <SourceRuntimeProvider runtime={runtime}>
        {children}
      </SourceRuntimeProvider>
    );
  };
}

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  resetClientQueryControllerForTests();
  resetClientSummaryStoreForTests();
  resetRouteRetentionForTests();
  resetVersionSnapshotsForTests();
  mocks.getVersion.mockReset();
  mocks.getGitStatus.mockReset();
  mocks.getGitFileProjections.mockReset();
  mocks.getVersion.mockResolvedValue({
    current: "0.8.0",
    latest: null,
    updateAvailable: false,
  });
  mocks.getGitStatus.mockResolvedValue(STATUS);
  mocks.getGitFileProjections.mockResolvedValue(MANIFEST);
});

afterEach(() => {
  cleanup();
  resetVersionSnapshotsForTests();
  resetClientQueryControllerForTests();
  resetClientSummaryStoreForTests();
  resetRouteRetentionForTests();
  vi.useRealTimers();
});

describe("useFileVersionControl", () => {
  it("keeps public shares off authenticated Git routes", async () => {
    const hook = renderHook(
      () => useFileVersionControl("project-a", "src/worktree.ts"),
      {
        wrapper: ({ children }) => (
          <PublicShareProvider
            value={{
              projectId: "project-a",
              relayUrl: "wss://relay.test",
              relayUsername: "owner",
              secret: "public-share-fixture",
            }}
          >
            {children}
          </PublicShareProvider>
        ),
      },
    );
    await settle();
    expect(mocks.getGitStatus).not.toHaveBeenCalled();
    expect(mocks.getGitFileProjections).not.toHaveBeenCalled();
    expect(hook.result.current).toMatchObject({
      loading: false,
      worktreeFile: null,
      cumulativeFile: null,
    });
  });

  it("uses one static projection without acquiring a live worktree lease", async () => {
    mocks.getVersion.mockResolvedValue({
      current: "0.8.0",
      latest: null,
      updateAvailable: false,
      capabilities: [
        GIT_LIVE_WORKTREE_SETTING_CAPABILITY,
        GIT_WORKING_TREE_SECTIONS_CAPABILITY,
      ],
    });
    const transport = new FakeSourceTransport();
    const hook = renderHook(
      () => [useSubject("src/worktree.ts"), useSubject("src/committed.ts")],
      { wrapper: createWrapper(createRuntime(transport)) },
    );
    await settle();

    expect(transport.getSubscriptions("worktree")).toHaveLength(0);
    expect(hook.result.current[0]).toMatchObject({
      loading: false,
      relativePath: "src/worktree.ts",
      worktreeFile: { path: "src/worktree.ts", linesAdded: 1 },
      cumulativeFile: null,
    });
    expect(hook.result.current[1]).toMatchObject({
      loading: false,
      relativePath: "src/committed.ts",
      worktreeFile: null,
      cumulativeFile: { path: "src/committed.ts", linesAdded: 2 },
    });
    expect(mocks.getGitStatus).toHaveBeenCalledTimes(1);
    expect(mocks.getGitStatus).toHaveBeenCalledWith("project-a", {});
    expect(mocks.getGitFileProjections).toHaveBeenCalledTimes(1);
  });

  it("does not lease a worktree for a non-Git project", async () => {
    mocks.getVersion.mockResolvedValue({
      current: "0.8.0",
      latest: null,
      updateAvailable: false,
      capabilities: [
        GIT_LIVE_WORKTREE_SETTING_CAPABILITY,
        GIT_WORKING_TREE_SECTIONS_CAPABILITY,
      ],
    });
    mocks.getGitStatus.mockResolvedValue({
      ...STATUS,
      isGitRepo: false,
      files: [],
      recentCommits: [],
    });
    const transport = new FakeSourceTransport();
    const hook = renderHook(() => useSubject("src/worktree.ts"), {
      wrapper: createWrapper(createRuntime(transport)),
    });
    await settle();

    expect(transport.getSubscriptions("worktree")).toHaveLength(0);
    expect(mocks.getGitStatus).toHaveBeenCalledTimes(1);
    expect(hook.result.current).toMatchObject({
      loading: false,
      worktreeFile: null,
      cumulativeFile: null,
    });
  });

  it("exposes only the exact projections containing the path", async () => {
    const worktree = renderHook(() => useSubject("src/worktree.ts"));
    const cumulative = renderHook(() => useSubject("src/committed.ts"));

    expect(worktree.result.current.loading).toBe(true);
    expect(cumulative.result.current.loading).toBe(true);

    await settle();

    expect(worktree.result.current).toMatchObject({
      loading: false,
      relativePath: "src/worktree.ts",
      worktreeFile: { path: "src/worktree.ts" },
      cumulativeFile: null,
    });
    expect(cumulative.result.current).toMatchObject({
      loading: false,
      relativePath: "src/committed.ts",
      worktreeFile: null,
      cumulativeFile: { path: "src/committed.ts" },
    });
    expect(mocks.getGitFileProjections).toHaveBeenCalledTimes(1);
  });

  it("keeps the prior projection visible until a refreshed one is ready", async () => {
    const sourceKey = LOCAL_CLIENT_SUMMARY_SOURCE_KEY;
    const hook = renderHook(() => useSubject("src/worktree.ts"));
    await settle();

    let resolveRefresh!: (value: GitFileProjectionManifest) => void;
    mocks.getGitFileProjections.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    const refreshedStatus = {
      ...STATUS,
      files: [{ ...STATUS.files[0]!, linesAdded: 2 }],
    };
    act(() => {
      writeRouteRetention(
        {
          sourceKey,
          routeId: "git-status:data",
          projectId: "project-a",
        },
        refreshedStatus,
        { ttlMs: 60_000 },
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(hook.result.current).toMatchObject({
      loading: true,
      worktreeFile: { path: "src/worktree.ts", linesAdded: 1 },
    });

    resolveRefresh({
      ...MANIFEST,
      worktreeFiles: [refreshedStatus.files[0]!],
    });
    await settle();

    expect(hook.result.current).toMatchObject({
      loading: false,
      worktreeFile: { path: "src/worktree.ts", linesAdded: 2 },
    });
  });

  it("discards the prior projection when its replacement fails", async () => {
    const sourceKey = LOCAL_CLIENT_SUMMARY_SOURCE_KEY;
    const hook = renderHook(() => useSubject("src/worktree.ts"));
    await settle();

    let rejectRefresh!: (error: Error) => void;
    mocks.getGitFileProjections.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectRefresh = reject;
      }),
    );
    act(() => {
      writeRouteRetention(
        {
          sourceKey,
          routeId: "git-status:data",
          projectId: "project-a",
        },
        {
          ...STATUS,
          files: [{ ...STATUS.files[0]!, linesAdded: 2 }],
        },
        { ttlMs: 60_000 },
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(hook.result.current).toMatchObject({
      loading: true,
      worktreeFile: { path: "src/worktree.ts", linesAdded: 1 },
    });

    rejectRefresh(new Error("projection unavailable"));
    await settle();

    expect(hook.result.current).toMatchObject({
      loading: false,
      worktreeFile: null,
      cumulativeFile: null,
    });
  });

  it("does not replace a current projection with a late refresh", async () => {
    const sourceKey = LOCAL_CLIENT_SUMMARY_SOURCE_KEY;
    const hook = renderHook(() => useSubject("src/worktree.ts"));
    await settle();

    let resolveOlder!: (value: GitFileProjectionManifest) => void;
    let resolveNewer!: (value: GitFileProjectionManifest) => void;
    mocks.getGitFileProjections
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOlder = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveNewer = resolve;
        }),
      );
    const publishStatus = (linesAdded: number) => {
      writeRouteRetention(
        {
          sourceKey,
          routeId: "git-status:data",
          projectId: "project-a",
        },
        {
          ...STATUS,
          files: [{ ...STATUS.files[0]!, linesAdded }],
        },
        { ttlMs: 60_000 },
      );
    };

    act(() => publishStatus(2));
    await act(async () => {
      await Promise.resolve();
    });
    act(() => publishStatus(3));
    await act(async () => {
      await Promise.resolve();
    });

    resolveNewer({
      ...MANIFEST,
      worktreeFiles: [{ ...STATUS.files[0]!, linesAdded: 3 }],
    });
    await settle();
    expect(hook.result.current.worktreeFile?.linesAdded).toBe(3);

    resolveOlder({
      ...MANIFEST,
      worktreeFiles: [{ ...STATUS.files[0]!, linesAdded: 2 }],
    });
    await settle();
    expect(hook.result.current).toMatchObject({
      loading: false,
      worktreeFile: { path: "src/worktree.ts", linesAdded: 3 },
    });
  });

  it("settles without selectors when the optional manifest fails", async () => {
    mocks.getGitFileProjections.mockRejectedValue(new Error("unavailable"));
    const hook = renderHook(() => useSubject("src/worktree.ts"));
    await settle();

    expect(hook.result.current).toMatchObject({
      loading: false,
      worktreeFile: null,
      cumulativeFile: null,
    });
  });

  it("mounts shared version links without publishing expired snapshots during render", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const rendered = render(<VersionLinksFixture count={3} />);
    await settle();
    expect(screen.getAllByText("Δ")).toHaveLength(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_001);
    });
    rendered.rerender(<VersionLinksFixture count={6} />);
    await settle();

    expect(screen.getAllByText("Δ")).toHaveLength(6);
    expect(consoleError).not.toHaveBeenCalled();
  });
});
