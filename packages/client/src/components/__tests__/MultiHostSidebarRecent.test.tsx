// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MultiHostWorkspaceControllerContext } from "../../contexts/MultiHostWorkspaceControllerContext";
import { I18nProvider } from "../../i18n";
import {
  FakeWorkspaceController,
  makeHostState,
  makeSnapshot,
} from "../../lib/__tests__/multiHostWorkspaceFixtures";
import { setMultiHostWorkspaceEnabled } from "../../lib/multiHostWorkspacePreference";
import { resetMultiHostWorkspaceUiForTests } from "../../lib/multiHostWorkspaceUi";
import { resetSourceRuntimeRegistryForTests } from "../../lib/sourceRuntime";
import { MultiHostSidebarRecent } from "../MultiHostSidebarRecent";

const feeds = vi.hoisted(() => ({ live: new Set<string>() }));

// Observe which background feeds are retained; no request is made.
vi.mock("../../lib/multiHostWorkspaceRecent", () => ({
  retainBackgroundRecentSessions: (runtime: { sourceKey: string }) => {
    feeds.live.add(runtime.sourceKey);
    return () => feeds.live.delete(runtime.sourceKey);
  },
}));

vi.mock("../../contexts/RemoteConnectionContext", () => ({
  useOptionalRemoteConnection: () => null,
}));

function renderRecent(visible: boolean) {
  const controller = new FakeWorkspaceController(
    makeSnapshot([makeHostState("alpha"), makeHostState("beta")]),
  );
  const tree = (shown: boolean) => (
    <I18nProvider>
      <MemoryRouter initialEntries={["/-/inbox"]}>
        <MultiHostWorkspaceControllerContext.Provider
          value={controller.asController()}
        >
          <MultiHostSidebarRecent onNavigate={() => {}} visible={shown} />
        </MultiHostWorkspaceControllerContext.Provider>
      </MemoryRouter>
    </I18nProvider>
  );
  const view = render(tree(visible));
  return { rerender: (shown: boolean) => view.rerender(tree(shown)) };
}

beforeEach(() => {
  localStorage.clear();
  resetMultiHostWorkspaceUiForTests();
  setMultiHostWorkspaceEnabled(true);
  feeds.live.clear();
});

afterEach(() => {
  cleanup();
  resetSourceRuntimeRegistryForTests();
  setMultiHostWorkspaceEnabled(false);
});

describe("MultiHostSidebarRecent background feeds", () => {
  it("retains feeds only while the merged list is expanded and on screen", () => {
    const { rerender } = renderRecent(false);
    // A collapsed desktop rail fetches nothing.
    expect(feeds.live.size).toBe(0);

    rerender(true);
    expect(feeds.live.size).toBe(2);

    fireEvent.click(screen.getByRole("button", { name: /Last 24 Hours/ }));
    expect(feeds.live.size).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: /Last 24 Hours/ }));
    expect(feeds.live.size).toBe(2);

    fireEvent.click(screen.getByRole("radio", { name: "Current host" }));
    expect(feeds.live.size).toBe(0);
  });
});
