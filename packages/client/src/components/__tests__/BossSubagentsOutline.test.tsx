import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_HOVERCARD_SHOW_DELAY_MS } from "../../hooks/useHoverCardAppearance";
import { clearedSubagentsKey } from "../../hooks/useClearedSubagents";
import { I18nProvider } from "../../i18n";
import { LOCAL_CLIENT_SUMMARY_SOURCE_KEY } from "../../lib/clientSummarySourceKey";
import {
  groupSessionSubagents,
  providerChildSubagent,
} from "../../lib/sessionSubagentGroups";
import type { ProviderChildSessionSummary } from "../../types";
import { ComposerSubagentsBar } from "../ComposerSubagentsBar";
import { SessionListItem } from "../SessionListItem";
import type { SidebarNestableSession } from "../sidebarCreatedSessionNesting";

const KEY = clearedSubagentsKey(LOCAL_CLIENT_SUMMARY_SOURCE_KEY, "boss", false);
const AT = "2026-12-30T12:00:00.000Z";
const LATER = "2026-12-30T12:05:00.000Z";

const worker: SidebarNestableSession = {
  id: "worker",
  projectId: "p",
  projectName: "p",
  title: "Worker",
  updatedAt: AT,
  ownership: { owner: "none" },
  provider: "claude",
};

const child = (
  id: string,
  status: ProviderChildSessionSummary["status"] = "completed",
  updatedAt = AT,
): ProviderChildSessionSummary => ({
  id,
  parentSessionId: "boss",
  title: `Child ${id}`,
  updatedAt,
  status,
});

function sidebar(
  children: ProviderChildSessionSummary[],
  {
    boss = true,
    viewed,
    workers = boss ? [worker] : [],
  }: {
    boss?: boolean;
    viewed?: string;
    workers?: SidebarNestableSession[];
  } = {},
) {
  return (
    <SessionListItem
      sessionId="boss"
      projectId="p"
      title="Boss"
      provider="claude"
      mode="compact"
      providerChildren={children}
      createdChildren={workers}
      activeProviderChildId={viewed}
      folder={
        boss
          ? {
              open: true,
              onOpenChange: () => {},
              renderRows: () => <li>Worker row</li>,
            }
          : undefined
      }
    />
  );
}

const rail = (children: ProviderChildSessionSummary[]) => (
  <div data-testid="rail">
    <ComposerSubagentsBar
      sessionId="boss"
      groups={groupSessionSubagents(
        children.map((row) =>
          providerChildSubagent(row, row.status, `/${row.id}`),
        ),
      )}
    />
  </div>
);

function Location() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

const page = (list: React.ReactNode, composer?: React.ReactNode) => (
  <MemoryRouter>
    <I18nProvider>
      <ul data-testid="sidebar">{list}</ul>
      {composer}
      <Location />
    </I18nProvider>
  </MemoryRouter>
);

const list = () => within(screen.getByTestId("sidebar"));
const toggle = () => list().queryByRole("button", { name: /^\d+ subagent/ });
const clear = () => list().queryByRole("button", { name: "Clear finished" });
const shown = () =>
  list()
    .queryAllByRole("link", { name: /^Child/ })
    .map((link) => link.textContent?.match(/^Child [a-z]/)?.[0]);

beforeEach(() => localStorage.removeItem(KEY));
afterEach(() => {
  cleanup();
  localStorage.removeItem(KEY);
  vi.useRealTimers();
});

it("opens a boss's subagents apart from the sessions it holds", () => {
  const view = render(page(sidebar([child("a"), child("b")])));
  expect(toggle()?.textContent).toBe("2 subagents");
  expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
  expect(shown()).toEqual([]);
  expect(list().getByText("Worker row")).toBeTruthy();

  fireEvent.click(toggle()!);
  expect(shown()).toEqual(["Child a", "Child b"]);
  fireEvent.click(toggle()!);
  expect(shown()).toEqual([]);
  expect(list().getByText("Worker row")).toBeTruthy();

  // The closed line says that one is at work, and opens for the one on screen.
  view.rerender(page(sidebar([child("a", "running"), child("b")])));
  expect(list().getByRole("img", { name: "1 active" })).toBeTruthy();
  view.rerender(
    page(sidebar([child("a", "running"), child("b")], { viewed: "b" })),
  );
  expect(shown()).toEqual(["Child a", "Child b"]);
});

it("clears only ended subagents and shows new and later ones", () => {
  const view = render(
    page(sidebar([child("a", "running"), child("b"), child("c", "failed")])),
  );
  fireEvent.click(toggle()!);
  fireEvent.click(clear()!);
  expect(shown()).toEqual(["Child a"]);
  expect(clear()).toBeNull();

  view.rerender(page(sidebar([child("b"), child("c", "failed")])));
  expect(toggle()).toBeNull();
  expect(list().getByText("Worker row")).toBeTruthy();

  view.rerender(
    page(
      sidebar([
        child("b", "completed", LATER),
        child("c", "failed"),
        child("d"),
      ]),
    ),
  );
  expect(shown()).toEqual(["Child b", "Child d"]);
});

it("shares its clears with the session's rail and other tabs", () => {
  const first = [child("a")];
  const second = [...first, child("b")];
  const view = render(page(sidebar(first), rail(first)));
  const railButtons = () =>
    within(screen.getByTestId("rail")).queryAllByRole("button");

  fireEvent.click(clear()!);
  expect(toggle()).toBeNull();
  expect(railButtons()).toEqual([]);

  view.rerender(page(sidebar(second), rail(second)));
  expect(toggle()?.textContent).toBe("1 subagent");
  fireEvent.click(
    within(screen.getByTestId("rail")).getByRole("button", {
      name: "Clear finished",
    }),
  );
  expect(toggle()).toBeNull();

  act(() => {
    localStorage.removeItem(KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
  });
  expect(toggle()?.textContent).toBe("2 subagents");
  expect(railButtons()).not.toEqual([]);
});

it("keeps one outline without a clear for a session that is not a boss", () => {
  render(page(sidebar([child("a"), child("b")], { boss: false })));
  expect(toggle()).toBeNull();
  fireEvent.click(
    list().getByRole("button", { name: "Show subagents for Boss" }),
  );
  expect(shown()).toEqual(["Child a", "Child b"]);
  expect(toggle()).toBeNull();
  expect(clear()).toBeNull();
});

it("keeps the row's hover card away and does not follow the row's link", () => {
  vi.useFakeTimers();
  render(page(sidebar([child("a"), child("b")])));
  const settle = () =>
    act(() => {
      vi.advanceTimersByTime(DEFAULT_HOVERCARD_SHOW_DELAY_MS * 2);
    });
  const row = document.querySelector("[data-session-list-item]")!;
  const mouse = { pointerType: "mouse", clientX: 20 };
  const reachesTooltips = vi.fn();
  document.addEventListener("pointermove", reachesTooltips, { once: true });
  for (const target of [toggle()!, clear()!]) {
    fireEvent.pointerMove(target, mouse);
    settle();
    expect(screen.queryByRole("tooltip")).toBeNull();
  }
  expect(reachesTooltips).toHaveBeenCalled();
  fireEvent.pointerMove(row, mouse);
  settle();
  expect(screen.getByRole("tooltip")).toBeTruthy();

  fireEvent.click(toggle()!);
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(shown()).toEqual(["Child a", "Child b"]);
  fireEvent.click(clear()!);
  expect(toggle()).toBeNull();
  expect(screen.getByTestId("location").textContent).toBe("/");
});

it("keeps an ordinary row's hover card away from its open subagents", () => {
  vi.useFakeTimers();
  render(page(sidebar([child("a")], { boss: false })));
  const settle = () =>
    act(() => {
      vi.advanceTimersByTime(DEFAULT_HOVERCARD_SHOW_DELAY_MS * 2);
    });
  const mouse = { pointerType: "mouse", clientX: 20 };
  const arrow = list().getByRole("button", {
    name: "Show subagents for Boss",
  });
  fireEvent.click(arrow);
  for (const target of [
    arrow,
    list().getByRole("link", { name: /^Child a/ }),
  ]) {
    fireEvent.pointerMove(target, mouse);
    settle();
    expect(screen.queryByRole("tooltip")).toBeNull();
  }
  fireEvent.pointerMove(
    document.querySelector("[data-session-list-item__link]")!,
    mouse,
  );
  settle();
  expect(screen.getByRole("tooltip")).toBeTruthy();
});

it("leaves the boss's worker rail alone", () => {
  const done = groupSessionSubagents([
    {
      kind: "created_session",
      // The same id as a native child must not matter either.
      id: "a",
      projectId: "p",
      href: "/worker",
      title: "Worker",
      status: "done",
      unread: false,
      updatedAt: AT,
    },
  ]);
  render(
    page(
      sidebar([child("a")]),
      <ComposerSubagentsBar sessionId="boss" isBoss groups={done} />,
    ),
  );
  fireEvent.click(clear()!);
  expect(toggle()).toBeNull();
  expect(screen.getByRole("button", { name: "Boss of 1 done" })).toBeTruthy();
});

it("lists a cleared subagent while it is on screen", () => {
  const children = [child("a"), child("b")];
  const view = render(page(sidebar(children)));
  fireEvent.click(clear()!);
  expect(toggle()).toBeNull();
  view.rerender(page(sidebar(children, { viewed: "b" })));
  expect(shown()).toEqual(["Child b"]);
  expect(clear()).toBeNull();
  view.rerender(page(sidebar(children)));
  expect(toggle()).toBeNull();
});

it("treats a boss with no sessions under it as an ordinary row", () => {
  render(page(sidebar([child("a")], { workers: [] })));
  expect(list().queryByText("Worker row")).toBeNull();
  expect(list().queryByRole("img", { name: "Sessions: 0" })).toBeNull();
  fireEvent.click(
    list().getByRole("button", { name: "Show subagents for Boss" }),
  );
  expect(shown()).toEqual(["Child a"]);
  expect(list().queryByText("Worker row")).toBeNull();
});
