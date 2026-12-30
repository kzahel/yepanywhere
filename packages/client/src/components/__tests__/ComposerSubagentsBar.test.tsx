import { toUrlProjectId } from "@yep-anywhere/shared";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import {
  type SessionSubagent,
  groupSessionSubagents,
} from "../../lib/sessionSubagentGroups";
import { ComposerSubagentsBar } from "../ComposerSubagentsBar";
import {
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  reportProjectCollectionSnapshot,
  resetClientSummaryStoreForTests,
} from "../../lib/clientSummaryStore";
import { invalidateLocalStorageValues } from "../../lib/localStorageValue";
import { UI_KEYS } from "../../lib/storageKeys";

const actions = vi.hoisted(() => ({
  end: vi.fn(),
  write: vi.fn(),
  read: vi.fn(async () => ({
    session: { id: "worker", provider: "codex", isStarred: true },
    ownership: { owner: "none" },
  })),
}));
vi.mock("../../api/client", async (original) => {
  const client = await original<typeof import("../../api/client")>();
  return {
    ...client,
    api: {
      ...client.api,
      getSessionMetadata: actions.read,
      updateSessionMetadata: actions.write,
    },
  };
});
vi.mock("../../hooks/useProjectBosses", () => ({
  useProjectBosses: () => ({
    enabled: true,
    bosses: [{ sessionId: "parent", projectId: "main" }],
    members: [{ sessionId: "worker", projectId: "main" }],
  }),
}));
vi.mock("../../hooks/useProjectBossActions", () => ({
  useProjectBossActions: () => ({ end: actions.end }),
}));

const v0: SessionSubagent = {
  id: "worker",
  kind: "created_session",
  projectId: "work",
  href: "/projects/work/sessions/worker",
  title: "Review cache race",
  provider: "codex",
  model: "gpt-5.4",
  status: "generating",
  unread: false,
  updatedAt: "2026-12-18T12:00:00Z",
};

const native: Extract<SessionSubagent, { kind: "provider_child" }> = {
  id: "worker",
  kind: "provider_child",
  href: "/projects/main/sessions/parent/agents/worker",
  title: "Survey test coverage",
  agentType: "Explore",
  status: "finished",
};

function renderRail(...rows: SessionSubagent[]) {
  return render(
    <MemoryRouter basename="/app" initialEntries={["/app/"]}>
      <I18nProvider>
        <ComposerSubagentsBar
          sessionId="parent"
          groups={groupSessionSubagents(rows)}
        />
      </I18nProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-18T12:01:00Z"));
});
afterEach(() => {
  cleanup();
  localStorage.removeItem(UI_KEYS.projectCodeNamesEnabled);
  invalidateLocalStorageValues(UI_KEYS.projectCodeNamesEnabled);
  resetClientSummaryStoreForTests();
  vi.useRealTimers();
});

describe("ComposerSubagentsBar", () => {
  it("lists started sessions apart, and goes away once the finished are cleared", () => {
    const { container } = render(
      <MemoryRouter>
        <I18nProvider>
          <ComposerSubagentsBar
            sessionId="starter"
            groups={groupSessionSubagents([{ ...v0, status: "finished" }])}
            startedSessions
          />
        </I18nProvider>
      </MemoryRouter>,
    );
    expect(screen.getByText("Started sessions")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear finished" }));
    expect(container.textContent).toBe("");
  });

  it("names only projects outside the boss project, even before projects load", () => {
    const bossProjectId = toUrlProjectId("/work/yepanywhere");
    const rows = [bossProjectId, toUrlProjectId("/work/agents")].map(
      (projectId) => ({
        ...v0,
        id: projectId,
        projectId,
        bossProjectId,
      }),
    );
    render(
      <MemoryRouter>
        <I18nProvider>
          <ComposerSubagentsBar
            sessionId="boss"
            isBoss
            groups={groupSessionSubagents(rows)}
          />
        </I18nProvider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Boss of/ }));
    expect(screen.getByText("agents")).toBeTruthy();
    expect(screen.queryByText("yepanywhere")).toBeNull();
    act(() =>
      reportProjectCollectionSnapshot(LOCAL_CLIENT_SUMMARY_SOURCE_KEY, {
        project: {
          id: toUrlProjectId("/work/agents"),
          name: "Tools",
          codeName: "agt",
          path: "/work/agents",
          sessionCount: 1,
          activeOwnedCount: 0,
          activeExternalCount: 0,
          lastActivity: null,
        },
      }),
    );
    expect(screen.getByText("Tools")).toBeTruthy();
    act(() => {
      localStorage.setItem(UI_KEYS.projectCodeNamesEnabled, "true");
      invalidateLocalStorageValues(UI_KEYS.projectCodeNamesEnabled);
      vi.advanceTimersByTime(60000);
    });
    const label = screen.getByText("agt");
    expect(
      label.nextElementSibling?.querySelector("[data-provider-badge]"),
    ).toBeTruthy();
    expect(label.nextElementSibling?.querySelector("time")?.textContent).toBe(
      "2m",
    );
    expect(screen.queryByText("yepanywhere")).toBeNull();
  });
  it("clears only settled rows across remounts and shows new and revived children", () => {
    const rail = (rows: SessionSubagent[], sessionId = "clear-test") => (
      <MemoryRouter>
        <I18nProvider>
          <ComposerSubagentsBar
            sessionId={sessionId}
            groups={groupSessionSubagents(rows)}
          />
        </I18nProvider>
      </MemoryRouter>
    );
    const first = render(rail([native, v0]));
    const summary = screen.getByRole("button", { name: /^Subagents/ });
    fireEvent.click(summary);
    fireEvent.click(screen.getByRole("button", { name: "Clear finished" }));
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    expect(
      screen.getByText("Review cache race", { selector: "a span[title]" }),
    ).toBeTruthy();
    first.unmount();
    const next = render(rail([native]));
    expect(screen.queryByRole("button")).toBeNull();
    next.rerender(rail([native], "another"));
    expect(screen.getByRole("button", { name: "Clear finished" })).toBeTruthy();
    next.rerender(rail([native, { ...native, id: "new", status: "failed" }]));
    expect(
      screen.getByRole("button", { name: "Subagents 1 failed" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear finished" }));
    expect(screen.queryByRole("button")).toBeNull();
    next.rerender(rail([{ ...native, status: "running" }]));
    expect(
      screen.getByRole("button", { name: /^Subagent Survey/ }),
    ).toBeTruthy();
    next.rerender(rail([native]));
    expect(screen.getByRole("button", { name: "Clear finished" })).toBeTruthy();
  });
  it("merges clears from separate tabs and reveals later results while away", () => {
    const worker = { ...v0, status: "finished" as const };
    const child = { ...native, updatedAt: v0.updatedAt };
    const rail = (...rows: SessionSubagent[]) => (
      <MemoryRouter>
        <I18nProvider>
          <ComposerSubagentsBar
            sessionId="tabs"
            groups={groupSessionSubagents(rows)}
          />
        </I18nProvider>
      </MemoryRouter>
    );
    const tabs = render(
      <>
        {rail(worker)}
        {rail(child)}
      </>,
    );
    for (const button of screen.getAllByRole("button", {
      name: "Clear finished",
    }))
      fireEvent.click(button);
    tabs.unmount();
    const back = render(
      rail({ ...worker, updatedAt: "2026-12-18T12:00:30Z" }, child),
    );
    expect(screen.queryByRole("button")).toBeNull();
    back.rerender(rail(worker, { ...child, status: "running" }));
    back.rerender(rail(worker, child));
    expect(screen.queryByRole("button")).toBeNull();
    back.rerender(
      rail(
        { ...worker, updatedAt: "2026-12-18T12:03:00Z" },
        { ...child, status: "failed" },
      ),
    );
    expect(
      screen.getByRole("button", { name: "Subagents 1 failed · 1 finished" }),
    ).toBeTruthy();
  });
  it("keeps the boss footer with an accurate label until a newer Done result arrives", () => {
    const rail = (updatedAt: string) => (
      <MemoryRouter>
        <I18nProvider>
          <ComposerSubagentsBar
            sessionId="done-only"
            isBoss
            footer={<span>Add session</span>}
            groups={groupSessionSubagents([
              { ...v0, status: "done", updatedAt },
            ])}
          />
        </I18nProvider>
      </MemoryRouter>
    );
    const first = render(rail("2026-12-18T12:00:00Z"));
    fireEvent.click(screen.getByRole("button", { name: "Boss of 1 done" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear done" }));
    expect(
      screen.getByRole("button", { name: "Boss of done workers hidden" }),
    ).toBeTruthy();
    expect(screen.getByText("Add session")).toBeTruthy();
    first.unmount();
    render(rail("2026-12-18T12:03:00Z"));
    fireEvent.click(screen.getByRole("button", { name: "Boss of 1 done" }));
    expect(screen.getByRole("button", { name: "Clear done" })).toBeTruthy();
  });
  it("clears the entire Done section without releasing or hiding active and idle members", () => {
    const rows = [
      v0,
      { ...v0, id: "idle", status: "idle" as const },
      ...["a", "b"].map((id) => ({ ...v0, id, status: "done" as const })),
    ];
    const rail = (
      <MemoryRouter>
        <I18nProvider>
          <ComposerSubagentsBar
            sessionId="clear-boss"
            isBoss
            groups={groupSessionSubagents(rows)}
          />
        </I18nProvider>
      </MemoryRouter>
    );
    const first = render(rail);
    const summary = screen.getByRole("button", { name: /^Boss of/ });
    fireEvent.click(summary);
    fireEvent.click(screen.getByRole("button", { name: "Done (2)" }));
    actions.end.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Clear done" }));
    expect(actions.end).not.toHaveBeenCalled();
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByText("Done (2)")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    first.unmount();
    render(rail);
    expect(
      screen.getByRole("button", { name: "Boss of 1 active · 1 idle" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Clear done" })).toBeNull();
  });
  it("edits a worker through a portaled menu without following the row link", async () => {
    renderRail(v0, native);
    fireEvent.click(screen.getByRole("button", { name: /^Subagents/ }));
    expect(actions.read).not.toHaveBeenCalled();
    const trigger = screen.getByRole("button", { name: "Session options" });
    expect(trigger.closest("a")).toBeNull();
    await act(async () => {
      fireEvent.keyDown(trigger, { key: "ArrowDown" });
    });
    const menu = screen.getByRole("menu");
    expect(screen.getByRole("region").contains(menu)).toBe(false);
    expect(actions.read).toHaveBeenCalledWith("work", "worker");
    fireEvent.click(within(menu).getByText("Rename..."));
    const input = within(screen.getByRole("dialog")).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Worker - QA" } });
    await act(async () => {
      fireEvent.click(screen.getByText("Save"));
    });
    expect(actions.write).toHaveBeenCalledWith("worker", {
      title: "Worker - QA",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => {
      fireEvent.click(trigger);
    });
    fireEvent.click(screen.getByText("Detach from boss"));
    expect(actions.end).toHaveBeenCalledWith("worker");
  });
  it("has no chrome when empty", () => {
    renderRail();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("marks a session its boss has not read about yet", () => {
    renderRail({ ...v0, bossPending: true }, { ...v0, id: "b", title: "B" });
    fireEvent.click(screen.getByRole("button"));
    const [first, second] = screen.getAllByRole("listitem");
    expect(first!.textContent).toContain("Pending · Generating");
    expect(second!.textContent).not.toContain("Pending");
  });

  it("counts mixed states and names each one in words", () => {
    const child = (
      id: string,
      status: (typeof native)["status"],
    ): SessionSubagent => ({ ...native, id, title: `Child ${id}`, status });
    renderRail(
      child("a", "running"),
      child("b", "failed"),
      child("c", "completed"),
      child("d", "finished"),
      child("e", "interrupted"),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Subagents 1 active · 1 failed · 1 interrupted · 2 finished",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "1 failed · 1 interrupted · 2 finished",
      }),
    );
    for (const [id, label] of [
      ["a", "Running"],
      ["b", "Failed"],
      ["c", "Completed"],
      ["d", "Finished"],
      ["e", "Interrupted"],
    ])
      expect(
        screen.getByRole("link", {
          name: new RegExp(`^Child ${id} ?${label}`),
        }),
      ).toBeTruthy();
  });

  it("summarizes a single active worker with provider, title and age", () => {
    renderRail(v0);
    let summary = screen.getByRole("button", {
      name: /Subagent Codex · Review cache race · 1m/,
    });
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    // The mark is decorative, so the collapsed name says the status too.
    expect(summary.textContent).toContain("Generating");
    cleanup();
    renderRail({ ...native, status: "running" });
    expect(
      screen.getByRole("button", {
        name: /^Subagent Survey test coverage ?Running$/,
      }),
    ).toBeTruthy();
    cleanup();
    renderRail(v0);
    summary = screen.getByRole("button", { name: /^Subagent Codex/ });
    fireEvent.click(summary);
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    const region = screen.getByRole("region", { name: "Subagents" });
    expect(within(region).getByText("Generating")).toBeTruthy();
    expect(within(region).getByRole("img", { name: /5\.4/ })).toBeTruthy();
  });

  it("discloses finished work inline with independent in-tab and new-tab links", () => {
    renderRail({ ...v0, pendingInputType: "user-question" }, native, {
      ...v0,
      id: "old",
      title: "Archive notes",
      status: "finished",
      unread: true,
    });
    const summary = screen.getByRole("button", {
      name: /Subagents 1 active · 2 finished 1 approval/,
    });
    fireEvent.click(summary);
    const details = within(screen.getByRole("region"));
    expect(details.getByText("Question needs an answer")).toBeTruthy();
    expect(details.queryByText("Survey test coverage")).toBeNull();
    const finished = details.getByRole("button", {
      name: "2 finished (1 unread)",
    });
    fireEvent.click(finished);
    expect(finished.getAttribute("aria-expanded")).toBe("true");
    expect(details.getByText("Finished · unread")).toBeTruthy();
    expect(details.getByText("Explore")).toBeTruthy();
    const child = details.getByRole("link", { name: /^Survey test coverage/ });
    expect(child.getAttribute("href")).toBe(
      "/app/projects/main/sessions/parent/agents/worker",
    );
    const newTab = details.getByRole("link", {
      name: "Open Survey test coverage in new tab",
    });
    expect(newTab.getAttribute("href")).toBe(child.getAttribute("href"));
    expect(newTab.getAttribute("target")).toBe("_blank");
    expect(newTab.getAttribute("rel")).toBe("noopener noreferrer");
    expect(child.contains(newTab)).toBe(false);
    fireEvent.click(finished);
    expect(
      details.queryByRole("link", { name: /^Survey test coverage/ }),
    ).toBeNull();
  });

  it.each([true, false])(
    "keeps idle workers visible and Done collapsed (active: %s)",
    (active) => {
      const groups = groupSessionSubagents([
        ...(active ? [v0] : []),
        {
          ...v0,
          id: "idle",
          title: "Waiting on jobs",
          status: "idle",
          unread: true,
        },
        {
          ...v0,
          id: "done",
          title: "Check results",
          status: "done",
          unread: true,
        },
      ]);
      render(
        <MemoryRouter>
          <I18nProvider>
            <ComposerSubagentsBar sessionId="parent" groups={groups} isBoss />
          </I18nProvider>
        </MemoryRouter>,
      );
      const rail = screen.getByRole("button", {
        name: active
          ? "Boss of 1 active · 1 idle · 1 done"
          : "Boss of 1 idle · 1 done",
      });
      fireEvent.click(rail);
      expect(
        screen.getByRole("link", { name: /^Waiting on jobs.*unread/ }),
      ).toBeTruthy();
      expect(screen.queryByText("Check results")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Done (1)" }));
      const done = screen.getByRole("link", {
        name: /^Check results.*Done.*unread/,
      });
      const row = within(done.closest("li")!);
      expect(
        row
          .getByRole("link", { name: "Open Check results in new tab" })
          .getAttribute("target"),
      ).toBe("_blank");
      expect(row.getByRole("button", { name: "Session options" })).toBeTruthy();
      fireEvent.click(rail);
      fireEvent.click(rail);
      expect(screen.queryByText("Check results")).toBeNull();
    },
  );

  it("shows finished rows directly when no work is active", () => {
    renderRail(native, { ...v0, status: "finished", unread: true });
    fireEvent.click(
      screen.getByRole("button", { name: /Subagents 2 finished · 1 unread/ }),
    );
    const details = within(screen.getByRole("region"));
    expect(
      details
        .getByRole("link", { name: /^Review cache race/ })
        .getAttribute("href"),
    ).toBe("/app/projects/work/sessions/worker");
    expect(
      details.getByRole("link", { name: /^Survey test coverage/ }),
    ).toBeTruthy();
    expect(details.getAllByRole("button")).toEqual([
      details.getByRole("button", { name: "Session options" }),
    ]);
  });
});
