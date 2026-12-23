// @vitest-environment jsdom

import type { ProviderSubagentState } from "@yep-anywhere/shared/provider-child-status";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetProcessesForTests } from "../../hooks/useProcesses";
import { I18nProvider } from "../../i18n";
import { activityBus } from "../../lib/activityBus";
import { resetClientQueryControllerForTests } from "../../lib/clientQueryController";
import { resetClientSummaryStoreForTests } from "../../lib/clientSummaryStore";
import type { SessionProviderPhaseEvent } from "../../lib/activityBus";
import { AgentsPage } from "../AgentsPage";

const { fetchJSON } = vi.hoisted(() => ({ fetchJSON: vi.fn() }));

vi.mock("../../api/client", () => ({ api: {}, fetchJSON }));
vi.mock("../../components/PageHeader", () => ({ PageHeader: () => null }));
vi.mock("../../hooks/useHostAgentProcesses", () => ({
  useHostAgentProcesses: () => ({
    enabled: false,
    supported: false,
    observations: [],
    loading: false,
    error: false,
  }),
}));

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const child = (id: string) => ({
  id,
  parentSessionId: "session-1",
  title: `Child ${id}`,
  // Quiet since long before the last three minutes, as a slow command is.
  updatedAt: new Date(NOW - 600_000).toISOString(),
  status: "running",
});

/** A child's state moved in the middle of its parent's turn. */
const phaseChanged = (subagents?: ProviderSubagentState[]) =>
  act(() =>
    activityBus.emitLocal("session-provider-phase-changed", {
      type: "session-provider-phase-changed",
      sessionId: "session-1",
      projectId: "project-1" as SessionProviderPhaseEvent["projectId"],
      providerPhase: { phase: "generating" },
      ...(subagents && { subagents }),
      timestamp: new Date(NOW).toISOString(),
    }),
  );

/** The words each child's line on the card says about it. */
const shown = () =>
  ["a1", "a2", "a3"].map(
    (id) =>
      screen
        .getByText(`Child ${id}`)
        .closest('[role="listitem"]')!
        .textContent!.match(
          /Running|Completed|Failed|Interrupted|Finished/,
        )?.[0],
  );

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW });
  fetchJSON.mockReset().mockResolvedValue({
    processes: [
      {
        id: "process-1",
        sessionId: "session-1",
        projectId: "project-1",
        projectPath: "/tmp/project",
        projectName: "Project",
        state: "in-turn",
        startedAt: new Date(NOW - 900_000).toISOString(),
        queueDepth: 0,
        sessionTitle: "Parent",
        provider: "claude",
        providerChildren: ["a1", "a2", "a3"].map(child),
      },
    ],
  });
  render(
    <I18nProvider>
      <MemoryRouter>
        <Routes>
          <Route element={<Outlet context={{ isWideScreen: true }} />}>
            <Route index element={<AgentsPage />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </I18nProvider>,
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
});
afterEach(() => {
  cleanup();
  resetProcessesForTests();
  resetClientQueryControllerForTests();
  resetClientSummaryStoreForTests();
  vi.useRealTimers();
});

it("shows a child's end at once while its siblings still run", async () => {
  const running = (id: string) => ({ id, status: "running" as const });
  expect(shown()).toEqual(["Running", "Running", "Running"]);

  phaseChanged([running("a1"), { id: "a2", status: "failed" }, running("a3")]);
  expect(shown()).toEqual(["Running", "Failed", "Running"]);

  phaseChanged([
    { id: "a1", status: "settled" },
    { id: "a2", status: "failed" },
    running("a3"),
  ]);
  expect(shown()).toEqual(["Finished", "Failed", "Running"]);

  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(fetchJSON).toHaveBeenCalledTimes(1);
});

it("keeps every child as read when an older server does not say which moved", () => {
  phaseChanged();
  expect(shown()).toEqual(["Running", "Running", "Running"]);
});
