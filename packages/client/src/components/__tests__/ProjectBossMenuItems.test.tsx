import type { ProjectBossRoster } from "@yep-anywhere/shared";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { MemoryRouter } from "react-router-dom";
import { ProjectBossBar } from "../ProjectBossBar";
import { ProjectBossMenuItems } from "../ProjectBossMenuItems";
import { Menu } from "../ui/Menu";

const state = vi.hoisted(() => ({
  roster: undefined as unknown,
  canStartAtOnce: true,
  calls: [] as unknown[][],
}));
vi.mock("../../hooks/useProjectBosses", () => ({
  useProjectBosses: () => state.roster,
}));
vi.mock("../../hooks/useProjectName", () => ({
  useProjectName: () => (id: string) => id.toUpperCase(),
}));
vi.mock("../../hooks/useProjectBossActions", () => ({
  useProjectBossActions: () => ({
    canStartAtOnce: state.canStartAtOnce,
    ...Object.fromEntries(
      ["makeBoss", "add", "end", "startOver"].map((name) => [
        name,
        (...args: unknown[]) => state.calls.push([name, ...args]),
      ]),
    ),
  }),
}));

const roster = (value: Partial<Record<keyof ProjectBossRoster, unknown>>) => ({
  enabled: true,
  bosses: [],
  members: [],
  ...value,
});

function show() {
  cleanup();
  render(
    <I18nProvider>
      <Menu
        open
        onClose={() => {}}
        anchorRef={{ current: document.body }}
        aria-label="Session options"
      >
        <ProjectBossMenuItems sessionId="s" projectId="app" />
      </Menu>
    </I18nProvider>,
  );
  return () =>
    screen.queryAllByRole("menuitem").map((entry) => entry.textContent);
}
const pick = (name: string) =>
  fireEvent.click(screen.getByRole("menuitem", { name }));

beforeEach(() => {
  state.calls = [];
  state.canStartAtOnce = true;
});
afterEach(cleanup);

it("offers nothing while bosses are off", () => {
  state.roster = roster({ enabled: false });
  expect(show()()).toEqual([]);
});

it("makes a boss of this session, or starts one over it", async () => {
  state.roster = roster({});
  const items = show();
  expect(items()).toEqual(["Make project boss", "Assign boss…"]);
  pick("Assign boss…");
  expect(items().slice(2)).toEqual([
    "New session",
    "New session with options…",
  ]);
  pick("New session");
  pick("New session with options…");
  pick("Make project boss");
  await waitFor(() =>
    expect(state.calls).toEqual([
      ["startOver", "s", "app", false],
      ["startOver", "s", "app", true],
      ["makeBoss", "s"],
    ]),
  );

  // Without saved launch settings there is nothing to start at once.
  state.canStartAtOnce = false;
  const unsaved = show();
  pick("Assign boss…");
  expect(unsaved().slice(2)).toEqual(["New session with options…"]);
});

it("adds to the project's boss, and names every boss when there are more", () => {
  const own = { projectId: "app", sessionId: "b", title: "App boss" };
  state.roster = roster({ bosses: [own] });
  expect(show()()).toEqual(["Add to boss: App boss"]);
  pick("Add to boss: App boss");
  expect(state.calls).toEqual([["add", "s", "app"]]);

  state.roster = roster({
    bosses: [{ projectId: "lib", sessionId: "l", title: "Lib boss" }, own],
  });
  const items = show();
  pick("Assign boss…");
  expect(items()).toEqual(["Assign boss…", "App boss", "Lib boss · LIB"]);
});

it("ends the part the session has", () => {
  const boss = { projectId: "app", sessionId: "b" };
  state.roster = roster({
    bosses: [boss],
    members: [{ projectId: "app", sessionId: "s" }],
  });
  expect(show()()).toEqual(["Detach from boss"]);
  state.roster = roster({ bosses: [{ ...boss, sessionId: "s" }] });
  expect(show()()).toEqual(["Stop being boss"]);
  pick("Stop being boss");
  expect(state.calls).toEqual([["end", "s"]]);
});

it("hides only the banner and keeps the same cross-project boss in the menu", () => {
  const closeDrawer = vi.fn();
  state.roster = roster({
    bosses: [{ projectId: "other", sessionId: "b", title: "Lead" }],
    members: [{ projectId: "other", sessionId: "s" }],
  });
  render(
    <MemoryRouter>
      <I18nProvider>
        <ProjectBossBar
          basePath=""
          sessionId="s"
          creatorId="b"
          creator="Creator"
        />
        <Menu
          open
          onClose={() => {}}
          anchorRef={{ current: document.body }}
          aria-label="Session options"
        >
          <ProjectBossMenuItems
            sessionId="s"
            projectId="app"
            onNavigate={closeDrawer}
          />
        </Menu>
      </I18nProvider>
    </MemoryRouter>,
  );
  const href = screen.getByRole("link").getAttribute("href");
  expect(href).toBe("/projects/other/sessions/b");
  fireEvent.click(screen.getByRole("button", { name: "Hide boss banner" }));
  expect(screen.queryByText("Creator")).toBeNull();
  expect(screen.queryByText("Detach")).toBeNull();
  expect(
    screen
      .getByRole("menuitem", { name: "Open boss: Lead" })
      .getAttribute("href"),
  ).toBe(href);
  pick("Open boss: Lead");
  expect(closeDrawer).toHaveBeenCalledOnce();
  pick("Show boss banner");
  expect(state.calls).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Detach" }));
  expect(state.calls).toEqual([["end", "s"]]);
});
