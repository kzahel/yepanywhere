// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { ProviderInfo } from "@yep-anywhere/shared";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import { OnboardingWizard } from "../OnboardingWizard";

interface ProvidersState {
  providers: ProviderInfo[];
  loading: boolean;
  stale: boolean;
  error: Error | null;
}

const providersState = vi.hoisted(() => ({
  current: {
    providers: [],
    loading: false,
    stale: false,
    error: null,
  } as ProvidersState,
}));
const refetch = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../../../hooks/useProviders", () => ({
  useProviders: () => ({ ...providersState.current, refetch }),
}));

vi.mock("../../../hooks/useRemoteBasePath", () => ({
  useRemoteBasePath: () => "/-/relay/host-a",
}));

function provider(
  name: ProviderInfo["name"],
  displayName: string,
  installed: boolean,
): ProviderInfo {
  return { name, displayName, installed, authenticated: false, enabled: true };
}

function setProviders(state: Partial<ProvidersState>) {
  providersState.current = {
    providers: [],
    loading: false,
    stale: false,
    error: null,
    ...state,
  };
}

function renderWizard() {
  const onComplete = vi.fn();
  const tree = () => (
    <I18nProvider>
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route
            path="/"
            element={<OnboardingWizard onComplete={onComplete} />}
          />
          <Route
            path="/-/relay/host-a/settings/remote"
            element={<p>remote settings page</p>}
          />
        </Routes>
      </MemoryRouter>
    </I18nProvider>
  );
  const view = render(tree());
  return { onComplete, rerender: () => view.rerender(tree()) };
}

function heading() {
  return screen.getByRole("heading", { level: 2 });
}

/** Text shown on the page, apart from the step's live status announcement. */
function shownText(text: string) {
  return screen
    .queryAllByText(text)
    .filter((element) => !element.closest('[role="status"]'));
}

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

beforeEach(() => {
  setProviders({
    providers: [
      provider("codex", "Codex", false),
      provider("claude", "Claude Code", true),
      provider("claude-gateway", "Claude Gateway", false),
    ],
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("OnboardingWizard", () => {
  it("walks the three steps with Next, Back and Skip, focusing each title", () => {
    const { onComplete } = renderWizard();

    expect(heading().textContent).toBe("Your Coding Agents");
    expect(screen.getByText("Step 1 of 3")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();

    click("Next");
    expect(heading().textContent).toBe("Choose Your Theme");
    expect(document.activeElement).toBe(heading());
    click("Back");
    expect(heading().textContent).toBe("Your Coding Agents");
    // Back is gone on the first step; focus must not fall to <body>.
    expect(document.activeElement).toBe(heading());

    click("Skip");
    expect(heading().textContent).toBe("Choose Your Theme");
    click("Skip");
    expect(heading().textContent).toBe("Remote Access & Companion Devices");
    expect(document.activeElement).toBe(heading());
    expect(screen.getByText("Step 3 of 3")).toBeTruthy();
    // The last step's own Skip finishes, so Skip all is not repeated there.
    expect(screen.queryByRole("button", { name: "Skip all" })).toBeNull();
    expect(onComplete).not.toHaveBeenCalled();

    click("Skip & Finish");
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("finishes from the first step with Skip all", () => {
    const { onComplete } = renderWizard();
    click("Skip all");
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("lists detected agents first and links setup for the missing ones", () => {
    renderWizard();

    const list = screen.getByRole("list", {
      name: "Coding agents on this server",
    });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => row.firstChild?.textContent)).toEqual([
      "Claude Code",
      "Codex",
    ]);
    expect(within(rows[0] as HTMLElement).queryByRole("link")).toBeNull();
    expect(
      within(rows[1] as HTMLElement)
        .getByRole("link", { name: "Set up Codex" })
        .getAttribute("href"),
    ).toBe("https://openai.com/codex/get-started/");
    expect(shownText("You're ready to start sessions")).toHaveLength(1);
    expect(
      screen.getByRole("link", { name: "Notifications and voice" }),
    ).toBeTruthy();
  });

  it("points to installs when no agent is detected and stays skippable", () => {
    setProviders({ providers: [] });
    renderWizard();

    expect(shownText("No coding agents detected yet")).toHaveLength(1);
    for (const name of ["Claude Code", "Codex", "Antigravity"]) {
      const link = screen.getByRole("link", { name: `Install ${name}` });
      expect(link.getAttribute("target")).toBe("_blank");
    }
    click("Check again");
    expect(refetch).toHaveBeenCalledTimes(1);
    click("Next");
    expect(heading().textContent).toBe("Choose Your Theme");
  });

  it("labels retained rows as last known when the refresh fails", () => {
    setProviders({
      providers: [provider("claude", "Claude Code", true)],
      error: new Error("host unreachable"),
    });
    renderWizard();

    expect(shownText("Couldn't check for coding agents")).toHaveLength(1);
    expect(
      screen.getByRole("list", {
        name: "Coding agents on this server, last known status",
      }),
    ).toBeTruthy();
    expect(shownText("You're ready to start sessions")).toHaveLength(0);
    expect(screen.getByRole("status").textContent).toBe(
      "Couldn't check for coding agents",
    );
    click("Next");
    expect(heading().textContent).toBe("Choose Your Theme");
  });

  it("keeps a first-load failure non-blocking", () => {
    setProviders({ error: new Error("older server") });
    renderWizard();

    expect(shownText("Couldn't check for coding agents")).toHaveLength(1);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByRole("link", { name: "Install Codex" })).toBeTruthy();
    click("Next");
    expect(heading().textContent).toBe("Choose Your Theme");
  });

  it("keeps the focused retry button mounted while the check runs", () => {
    setProviders({ providers: [] });
    const { rerender } = renderWizard();
    const retry = screen.getByRole("button", { name: "Check again" });
    retry.focus();
    fireEvent.click(retry);

    setProviders({ providers: [], loading: true });
    rerender();

    expect(screen.getByRole("button", { name: "Check again" })).toBe(retry);
    expect(retry.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(retry);
    expect(screen.getByRole("status").textContent).toBe(
      "Checking for installed coding agents…",
    );
  });

  it("leads remote access with the free encrypted relay and opens its settings", () => {
    const { onComplete } = renderWizard();
    click("Next");
    click("Next");

    const body = document.body.textContent ?? "";
    expect(body).toContain("Free end-to-end encrypted relay");
    expect(body).toContain("yepanywhere.com/remote");
    expect(body).toContain("self-hosted relay");
    expect(body).toContain("Open testing in supported regions");
    expect(body).not.toMatch(/relay server URL/i);
    expect(
      screen.getByRole("link", { name: "Android Open testing" }),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Chrome extension" })).toBeTruthy();

    click("Set Up Remote Access");
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(screen.getByText("remote settings page")).toBeTruthy();
  });
});
