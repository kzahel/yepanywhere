import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSubagent } from "../../hooks/useSessionSubagents";
import { I18nProvider } from "../../i18n";
import { ComposerSubagentsBar } from "../ComposerSubagentsBar";

const useSubagents = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useSessionSubagents", () => ({
  useSessionSubagents: useSubagents,
}));

const v0: SessionSubagent = {
  id: "worker",
  kind: "created_session",
  href: "/projects/work/sessions/worker",
  title: "Review cache race",
  provider: "codex",
  model: "gpt-5.4",
  status: "generating",
  unread: false,
  updatedAt: "2026-12-18T12:00:00Z",
};

const native: SessionSubagent = {
  id: "worker",
  kind: "provider_child",
  href: "/projects/main/sessions/parent/agents/worker",
  title: "Survey test coverage",
  agentType: "Explore",
  status: "finished",
};

function setRows(active: SessionSubagent[], inactive: SessionSubagent[]) {
  useSubagents.mockReturnValue({
    active,
    inactive,
    approvalCount: active.filter((row) => row.pendingInputType).length,
    unreadInactiveCount: inactive.filter((row) => row.unread).length,
  });
}

function renderRail(hidden = false) {
  return render(
    <MemoryRouter basename="/app" initialEntries={["/app/"]}>
      <I18nProvider>
        <ComposerSubagentsBar
          hidden={hidden}
          sessionId="parent"
          projectId="main"
          basePath=""
          processState="in-turn"
        />
      </I18nProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  setRows([], []);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-18T12:01:00Z"));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ComposerSubagentsBar", () => {
  it("has no chrome when empty or when the composer owns a pending request", () => {
    const empty = renderRail();
    expect(screen.queryByRole("button")).toBeNull();
    empty.unmount();
    setRows([v0], [native]);
    renderRail(true);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("summarizes a single active worker with provider, title and age", () => {
    setRows([v0], []);
    renderRail();
    const summary = screen.getByRole("button", {
      name: /Subagent Codex · Review cache race · 1m/,
    });
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(summary);
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    const region = screen.getByRole("region", { name: "Subagents" });
    expect(within(region).getByText("Generating")).toBeTruthy();
    expect(within(region).getByRole("img", { name: /5\.4/ })).toBeTruthy();
  });

  it("discloses finished work inline with independent in-tab and new-tab links", () => {
    setRows(
      [{ ...v0, pendingInputType: "user-question" }],
      [
        native,
        {
          ...v0,
          id: "old",
          title: "Archive notes",
          status: "finished",
          unread: true,
        },
      ],
    );
    renderRail();
    const summary = screen.getByRole("button", {
      name: /Subagents 1 active · 2 done 1 approval/,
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

  it("shows finished rows directly when no work is active", () => {
    setRows([], [native, { ...v0, status: "finished", unread: true }]);
    renderRail();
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
    expect(details.queryByRole("button")).toBeNull();
  });
});
