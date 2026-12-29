import type { ProjectBossRoster } from "@yep-anywhere/shared";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  reportSessionCollectionMetadataChanged,
  resetClientSummaryStoreForTests,
} from "../../lib/clientSummaryStore";
import { activityBus } from "../../lib/activityBus";
import { useSidebarBossRecords } from "../useSidebarBossRecords";

const { state, transport } = vi.hoisted(() => ({
  state: { roster: {}, supported: true },
  transport: { fetch: vi.fn() },
}));
vi.mock("../useProjectBosses", () => ({
  useProjectBosses: () => state.roster,
}));
vi.mock("../useVersion", () => ({
  useVersion: () => ({
    version: {
      current: state.supported ? "0.16.1" : "0.16.0",
      capabilities: [],
    },
  }),
}));
vi.mock("../../contexts/SourceRuntimeContext", () => ({
  useCurrentSourceRuntime: () => ({
    sourceKey: LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
    transport,
  }),
}));

const roster = {
  enabled: true,
  asOf: 1,
  bosses: [{ projectId: "p", sessionId: "boss", title: "Boss" }],
  members: [
    {
      projectId: "p",
      sessionId: "old",
      sessionProjectId: "q",
      title: "Old work",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
    // Its transcript has not been found yet.
    { projectId: "p", sessionId: "new" },
    // Its project has no boss.
    { projectId: "other", sessionId: "loose" },
  ],
} as unknown as ProjectBossRoster;

beforeEach(() => {
  resetClientSummaryStoreForTests();
  transport.fetch.mockReset();
  state.roster = roster;
  state.supported = true;
});
afterEach(cleanup);

const byId = (records: { id: string }[]) =>
  Object.fromEntries(records.map((record) => [record.id, record]));

it("lists the whole roster before any row is known, then reads the rows once", async () => {
  let answer!: (value: unknown) => void;
  transport.fetch.mockReturnValue(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  const { result } = renderHook(() => useSidebarBossRecords());
  expect(byId(result.current.bossRecords)).toMatchObject({
    boss: { projectId: "p", title: "Boss" },
    old: {
      projectId: "q",
      title: "Old work",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
    new: { projectId: "p" },
  });
  expect(result.current.bossRecords).toHaveLength(3);
  expect([...result.current.bossOf]).toEqual([
    ["boss", "boss"],
    ["old", "boss"],
    ["new", "boss"],
  ]);

  await waitFor(() => expect(transport.fetch).toHaveBeenCalledTimes(1));
  expect(transport.fetch).toHaveBeenCalledWith(
    "/sessions?summaryMode=retained&ids=boss%2Cnew%2Cold",
  );
  await act(async () =>
    answer({
      sessions: [
        {
          id: "old",
          projectId: "q",
          projectName: "q",
          provider: "claude",
          title: "Old work",
          updatedAt: "2026-01-02T00:00:00.000Z",
          hasUnread: true,
          messageCount: 3,
        },
      ],
      hasMore: false,
    }),
  );
  await waitFor(() =>
    expect(byId(result.current.bossRecords)).toMatchObject({
      old: { provider: "claude", hasUnread: true },
      new: { projectId: "p" },
    }),
  );

  // Changes to rows, and rows that stay unknown, ask for nothing more.
  act(() =>
    reportSessionCollectionMetadataChanged(LOCAL_CLIENT_SUMMARY_SOURCE_KEY, {
      type: "session-metadata-changed",
      sessionId: "new",
      starred: true,
      timestamp: new Date().toISOString(),
    }),
  );
  expect(byId(result.current.bossRecords)).toMatchObject({
    new: { projectId: "p", isStarred: true },
  });
  expect(transport.fetch).toHaveBeenCalledTimes(1);
});

it("sends no ids to a server that would ignore them", () => {
  state.supported = false;
  const { result } = renderHook(() => useSidebarBossRecords());
  expect(result.current.bossRecords).toHaveLength(3);
  expect(transport.fetch).not.toHaveBeenCalled();
});

it("reads a large roster in parts, and again once the catalog has filled in", async () => {
  state.roster = {
    ...roster,
    members: Array.from({ length: 450 }, (_, index) => ({
      projectId: "p",
      sessionId: `member-${index}`,
    })),
  };
  const catalog = { complete: false };
  transport.fetch.mockResolvedValue({ sessions: [], hasMore: false, catalog });
  renderHook(() => useSidebarBossRecords());
  await waitFor(() => expect(transport.fetch).toHaveBeenCalledTimes(3));
  const asked = transport.fetch.mock.calls.flatMap(([path]) =>
    new URLSearchParams(path.split("?")[1]).get("ids")!.split(","),
  );
  expect(new Set(asked).size).toBe(451);
  expect(asked).toHaveLength(451);

  const updated = () =>
    act(() =>
      activityBus.emitLocal("session-catalog-updated", {
        type: "session-catalog-updated",
        timestamp: new Date().toISOString(),
      } as never),
    );
  transport.fetch.mockResolvedValue({ sessions: [], hasMore: false });
  await act(async () => {});
  updated();
  await waitFor(() => expect(transport.fetch).toHaveBeenCalledTimes(6));
  await act(async () => {});
  // A complete catalog that changes says nothing about these rows.
  updated();
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(transport.fetch).toHaveBeenCalledTimes(6);
});
