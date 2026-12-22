// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { INBOX_HIERARCHY_CAPABILITY } from "@yep-anywhere/shared";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../test/pointerEventShim";
import type { InboxItem } from "../../api/inbox";
import { I18nProvider } from "../../i18n";
import { invalidateLocalStorageValues } from "../../lib/localStorageValue";
import { InboxContent } from "../InboxContent";

/** Live updates against the real session card, which owns rename and focus. */
const { inbox, api } = vi.hoisted(() => ({
  inbox: {
    needsAttention: [] as unknown[],
    active: [] as unknown[],
    recentActivity: [] as unknown[],
    unread8h: [] as unknown[],
    unread24h: [] as unknown[],
    parents: {} as Record<string, unknown>,
    hiddenChildCounts: {} as Record<string, number>,
  },
  api: {
    updateSessionMetadata: vi.fn(async (..._args: unknown[]) => ({})),
    markSessionSeen: vi.fn(async (..._args: unknown[]) => ({})),
    markSessionUnread: vi.fn(async (..._args: unknown[]) => ({})),
  },
}));

vi.mock("../../api/client", () => ({ api }));
vi.mock("../ui/ConfirmDialog", () => ({ confirmDialog: async () => true }));
vi.mock("../../contexts/InboxContext", () => ({
  useInboxContext: () => ({
    ...inbox,
    settledNeedsAttention: inbox.needsAttention,
    loading: false,
    error: null,
    warning: null,
    includeHidden: false,
    refresh: vi.fn(),
    refetch: vi.fn(),
  }),
}));
vi.mock("../../hooks/useProjectQueues", () => ({
  useProjectQueues: () => ({ items: [], loading: false }),
}));
vi.mock("../../hooks/useVersion", () => ({
  useVersion: () => ({
    version: { capabilities: [INBOX_HIERARCHY_CAPABILITY] },
  }),
}));
vi.mock("../../hooks/useServerSettings", () => ({
  useServerSettings: () => ({ settings: {} }),
}));
vi.mock("../../hooks/usePublicShareStatus", () => ({
  usePublicShareStatus: () => ({ status: null }),
}));

const row = (
  sessionId: string,
  createdBySessionId?: string,
  extra: Partial<InboxItem> = {},
): InboxItem => ({
  sessionId,
  projectId: "one",
  projectName: "Project one",
  sessionTitle: `Title ${sessionId}`,
  updatedAt: new Date().toISOString(),
  createdBySessionId,
  ...extra,
});
const running = { activity: "in-turn" } as const;
const asking = { pendingInputType: "tool-approval" } as const;

const ui = () => (
  <I18nProvider>
    <MemoryRouter>
      <InboxContent />
    </MemoryRouter>
  </I18nProvider>
);

/** The section heading a session's own card is under. */
function sectionOf(sessionId: string) {
  const card = document.querySelector(`[data-session-id="${sessionId}"]`);
  return card?.closest("section")?.querySelector("h2")?.textContent ?? null;
}
const card = (sessionId: string) =>
  document.querySelector<HTMLElement>(`[data-session-id="${sessionId}"]`)!;
const link = (sessionId: string) =>
  within(card(sessionId)).getByRole("link", {
    name: new RegExp(`Title ${sessionId}`),
  });

function startRename(sessionId: string) {
  fireEvent.click(
    within(card(sessionId)).getByRole("button", { name: "Session options" }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: /Rename/ }));
  return screen.getByRole<HTMLInputElement>("textbox", {
    name: "Session title",
  });
}

describe("InboxContent live moves", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("yep-anywhere-inbox-hierarchy-mode:local", "grouped");
    invalidateLocalStorageValues();
    vi.clearAllMocks();
    inbox.needsAttention = [];
    inbox.active = [
      row("other", undefined, running),
      row("boss", undefined, running),
      row("child", "boss", running),
    ];
    inbox.recentActivity = [];
    inbox.parents = {};
    inbox.hiddenChildCounts = {};
  });

  afterEach(cleanup);

  it("keeps a rename in place while its child is promoted, then moves the card", async () => {
    const view = render(ui());
    const input = startRename("boss");
    expect(document.activeElement).toBe(input);

    const asks = () => {
      inbox.needsAttention = [row("child", "boss", asking)];
      inbox.active = [
        row("other", undefined, running),
        row("boss", undefined, running),
      ];
    };
    const settles = () => {
      inbox.needsAttention = [];
      inbox.active = [
        row("other", undefined, running),
        row("boss", undefined, running),
        row("child", "boss", running),
      ];
    };
    // Its last child leaving, or its own row, would rebuild the card too.
    const childLeaves = () => {
      inbox.needsAttention = [];
      inbox.active = [row("boss", undefined, running)];
    };
    const allLeave = () => {
      inbox.active = [];
    };
    const updates = [asks, settles, childLeaves, allLeave, asks];
    let typed = "";
    for (const [index, key] of [..."Renamed"].entries()) {
      typed += key;
      fireEvent.change(input, { target: { value: typed } });
      updates[index]?.();
      view.rerender(ui());
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe(typed);
      expect(sectionOf("boss")).toMatch(/^Active/);
    }

    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(api.updateSessionMetadata).toHaveBeenCalledWith("boss", {
      title: "Renamed",
    });
    expect(input.isConnected).toBe(false);
    expect(sectionOf("boss")).toMatch(/^Needs Attention/);
    expect(document.activeElement).toBe(link("boss"));
  });

  it("keeps a withdrawn session's rename, but not its bulk actions or children", async () => {
    inbox.hiddenChildCounts = { boss: 4 };
    const view = render(ui());
    fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const selected = () =>
      screen
        .getAllByRole<HTMLInputElement>("checkbox")
        .filter((box) => box.checked)
        .map((box) => box.getAttribute("aria-label"));
    fireEvent.click(screen.getByRole("button", { name: "Select tier" }));
    expect(selected()).toEqual(["Select Title other", "Select Title boss"]);
    const input = startRename("boss");
    fireEvent.change(input, { target: { value: "Half a ti" } });

    const childRow = () =>
      document.querySelector('[data-inbox-tree-child="child"]');
    expect(childRow()).toBeTruthy();
    // Its child goes first, then the session itself.
    inbox.active = inbox.active.slice(0, 2);
    view.rerender(ui());
    expect(childRow()).toBeNull();
    expect(screen.queryByText(/not shown in Inbox/)).toBeNull();
    expect(selected()).toHaveLength(2);
    inbox.active = inbox.active.slice(0, 1);
    view.rerender(ui());
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("Half a ti");
    expect(selected()).toEqual(["Select Title other"]);
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);

    // The tier's toggle counts the other card alone, and marks only it.
    fireEvent.click(screen.getByRole("button", { name: "Deselect tier" }));
    fireEvent.click(screen.getByRole("button", { name: "Select tier" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    });
    expect(api.updateSessionMetadata.mock.calls).toEqual([
      ["other", { archived: true }],
    ]);
  });

  it("does not hold a card for another view, or after its rename is cancelled", () => {
    const view = render(ui());
    const input = startRename("boss");
    fireEvent.keyDown(input, { key: "Escape" });
    inbox.needsAttention = [row("child", "boss", asking)];
    inbox.active = [row("boss", undefined, running)];
    view.rerender(ui());
    expect(sectionOf("boss")).toMatch(/^Needs Attention/);

    startRename("boss");
    fireEvent.click(screen.getByRole("radio", { name: "Flat" }));
    expect(sectionOf("boss")).toMatch(/^Active/);
  });

  it("keeps r and u on the focused session after its card moves", async () => {
    const view = render(ui());
    const before = link("boss");
    before.focus();
    inbox.needsAttention = [row("child", "boss", asking)];
    inbox.active = [row("boss", undefined, running)];
    view.rerender(ui());
    expect(before.isConnected).toBe(false);
    expect(document.activeElement).toBe(link("boss"));
    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: "u" });
    });
    expect(api.markSessionUnread).toHaveBeenCalledWith("boss");

    inbox.needsAttention = [];
    inbox.active = [
      row("boss", undefined, running),
      row("child", "boss", running),
    ];
    view.rerender(ui());
    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: "r" });
    });
    expect(api.markSessionSeen).toHaveBeenCalledWith("boss");
  });

  it("returns focus to the same control, or to where a session was nested", () => {
    const view = render(ui());
    const toggle = () =>
      screen.getByRole("button", { name: /^Child sessions of Title boss/ });
    const promote = () => {
      inbox.needsAttention = [row("child", "boss", asking)];
      inbox.active = [row("boss", undefined, running)];
      view.rerender(ui());
    };
    const demote = () => {
      inbox.needsAttention = [];
      inbox.active = [
        row("boss", undefined, running),
        row("child", "boss", running),
      ];
      view.rerender(ui());
    };
    toggle().focus();
    promote();
    expect(document.activeElement).toBe(toggle());

    const menu = () =>
      within(card("boss")).getByRole("button", { name: "Session options" });
    menu().focus();
    demote();
    expect(document.activeElement).toBe(menu());

    // The tree the child opened closes when its request is answered.
    promote();
    document
      .querySelector<HTMLElement>('[data-inbox-tree-child="child"]')!
      .focus();
    demote();
    expect(document.activeElement).toBe(toggle());

    // Focus the user has since moved away is left alone.
    link("boss").focus();
    link("boss").blur();
    promote();
    expect(document.activeElement).toBe(document.body);

    // A top-level row that resumes folds into its creator's closed tree.
    inbox.needsAttention = [];
    inbox.active = [];
    inbox.recentActivity = [row("child", "boss")];
    inbox.parents = { boss: row("boss") };
    view.rerender(ui());
    link("child").focus();
    inbox.active = [row("child", "boss", running)];
    inbox.recentActivity = [];
    view.rerender(ui());
    expect(document.activeElement).toBe(toggle());
  });
});
