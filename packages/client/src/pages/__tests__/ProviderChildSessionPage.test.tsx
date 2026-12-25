// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getAgentSession, parentRecord } = vi.hoisted(() => ({
  getAgentSession: vi.fn(),
  parentRecord: {
    current: undefined as Record<string, unknown> | undefined,
  },
}));

vi.mock("../../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api/client")>();
  return { ...actual, api: { ...actual.api, getAgentSession } };
});

vi.mock("../../hooks/useRemoteBasePath", () => ({
  useRemoteBasePath: () => "",
}));

vi.mock("../../hooks/useDocumentTitle", () => ({
  useDocumentTitle: () => {},
}));

vi.mock("../../hooks/useProjects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useProjects")>()),
  useProject: () => ({
    project: { id: "proj-1", name: "yepanywhere", path: "/work/ya" },
    loading: false,
    error: null,
  }),
}));

vi.mock("../../lib/clientSummaryStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/clientSummaryStore")>()),
  useSessionCollectionRecord: () => parentRecord.current,
}));

import { SchemaValidationProvider } from "../../contexts/SchemaValidationContext";
import { ToastProvider } from "../../contexts/ToastContext";
import { I18nProvider } from "../../i18n";
import type { NavigationLayoutContext } from "../../layouts";
import { activityBus } from "../../lib/activityBus";
import { invalidateLocalStorageValues } from "../../lib/localStorageValue";
import { UI_KEYS } from "../../lib/storageKeys";
import type { AgentSession, Message } from "../../types";
import { ProviderChildSessionPage } from "../ProviderChildSessionPage";

function userMessage(uuid: string, content: string): Message {
  return { type: "user", uuid, message: { role: "user", content } };
}

function assistantMessage(uuid: string, content: string): Message {
  return { type: "assistant", uuid, message: { role: "assistant", content } };
}

const CHILD_URL = "/projects/proj-1/sessions/sess-1/agents/child-1";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function childSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    messages: [
      userMessage("child-user", "Find every caller of the header control"),
      assistantMessage("child-assistant", "Found three callers in the client"),
    ],
    status: "completed",
    agentType: "Explore",
    description: "Search the repo",
    ...overrides,
  };
}

function renderPage({
  url = CHILD_URL,
  isWideScreen = false,
}: {
  url?: string;
  isWideScreen?: boolean;
} = {}) {
  const navigation: NavigationLayoutContext = {
    openSidebar: vi.fn(),
    isWideScreen,
    isSidebarCollapsed: false,
    toggleSidebar: vi.fn(),
  };
  const Providers = ({ children }: { children: ReactNode }) => (
    <I18nProvider>
      <ToastProvider>
        <SchemaValidationProvider>{children}</SchemaValidationProvider>
      </ToastProvider>
    </I18nProvider>
  );
  const page = () => (
    <Providers>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route element={<Outlet context={navigation} />}>
            <Route
              path="/projects/:projectId/sessions/:sessionId/agents/:agentId"
              element={<ProviderChildSessionPage />}
            />
            <Route
              path="/projects/:projectId/sessions/:sessionId/agents/"
              element={<ProviderChildSessionPage />}
            />
          </Route>
        </Routes>
      </MemoryRouter>
    </Providers>
  );
  const view = render(page());
  return { ...navigation, rerender: () => view.rerender(page()) };
}

/**
 * Emits a change and settles the read it causes, through the passive effects
 * of the resulting commit. `findBy` alone resolves on the commit, when the page
 * may not yet have dropped the subscriptions a settled child no longer needs.
 */
async function emitChildFileChange(
  path = "/native/sess-1/subagents/child-1.jsonl",
) {
  await act(async () => {
    activityBus.emitLocal("file-change", {
      type: "file-change",
      provider: "claude",
      path,
      relativePath: path,
      changeType: "modify",
      timestamp: new Date().toISOString(),
      fileType: "agent-session",
    });
  });
}

describe("ProviderChildSessionPage", () => {
  beforeEach(() => {
    Object.defineProperty(window, "ResizeObserver", {
      configurable: true,
      value: class {
        observe() {}
        disconnect() {}
      },
    });
    window.localStorage.clear();
    window.localStorage.setItem(UI_KEYS.conversationView, "false");
    invalidateLocalStorageValues();
    getAgentSession.mockReset();
    parentRecord.current = {
      id: "sess-1",
      title: "Ship issue 17",
      provider: "claude",
      providerChildren: [
        {
          id: "child-1",
          parentSessionId: "sess-1",
          title: "Search the repo",
          agentType: "Explore",
          updatedAt: "2026-12-18T10:00:00Z",
        },
      ],
      observedAt: 1,
    };
  });

  afterEach(() => {
    cleanup();
  });

  it("renders the child transcript in the read-only session shell", async () => {
    getAgentSession.mockResolvedValue(childSession());
    const navigation = renderPage();

    expect(
      await screen.findByText("Found three callers in the client"),
    ).toBeTruthy();
    expect(getAgentSession).toHaveBeenCalledWith("proj-1", "sess-1", "child-1");
    expect(
      screen.getByText("Find every caller of the header control"),
    ).toBeTruthy();

    const heading = screen.getByRole("heading", {
      level: 1,
      name: "Search the repo",
    });
    const header = heading.closest("header");
    expect(header).not.toBeNull();
    expect(within(header!).getByText("Explore")).toBeTruthy();
    expect(within(header!).getByText("Claude")).toBeTruthy();
    expect(
      within(header!).getByRole("link", { name: "yepanywhere" }),
    ).toHaveProperty(
      "href",
      expect.stringContaining("/sessions?project=proj-1"),
    );

    fireEvent.click(
      within(header!).getByRole("button", { name: "Open sidebar" }),
    );
    expect(navigation.openSidebar).toHaveBeenCalledTimes(1);

    const parentLink = screen.getByRole("link", {
      name: /Subagent of:\s*Ship issue 17/,
    });
    expect(parentLink.getAttribute("href")).toBe(
      "/projects/proj-1/sessions/sess-1",
    );
    expect(screen.getByText("Read-only")).toBeTruthy();
    expect(screen.getByText("Completed")).toBeTruthy();
    expect(screen.queryByText("Running")).toBeNull();

    const footer = screen.getByRole("contentinfo");
    expect(within(footer).getByText("Read-only native subagent")).toBeTruthy();
    expect(
      within(footer).getByText(/Continue the conversation in the parent/),
    ).toBeTruthy();
    expect(
      within(footer)
        .getByRole("link", { name: "Open parent →" })
        .getAttribute("href"),
    ).toBe("/projects/proj-1/sessions/sess-1");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("leaves the sidebar toggle to the desktop sidebar on wide screens", async () => {
    getAgentSession.mockResolvedValue(childSession());
    renderPage({ isWideScreen: true });

    await screen.findByText("Found three callers in the client");
    expect(screen.queryByRole("button", { name: "Open sidebar" })).toBeNull();
  });

  it("shows loading, then the empty state, from summary facts alone", async () => {
    const load = deferred<AgentSession>();
    getAgentSession.mockReturnValue(load.promise);
    parentRecord.current = undefined;
    renderPage();

    expect(screen.getByText("Loading provider subagent…")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: /Subagent of:\s*parent session/ }),
    ).toBeTruthy();
    expect(screen.getByText("Read-only native subagent")).toBeTruthy();

    await act(async () => {
      load.resolve(childSession({ messages: [] }));
    });
    expect(
      screen.getByText("This provider subagent has no messages yet."),
    ).toBeTruthy();
  });

  it("reports a load failure without dropping the way back", async () => {
    getAgentSession.mockRejectedValue(new Error("Agent session not found"));
    renderPage();

    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringContaining("Agent session not found"),
    );
    expect(screen.getByRole("link", { name: "Open parent →" })).toBeTruthy();
  });

  it("reports an incomplete URL", () => {
    renderPage({ url: "/projects/proj-1/sessions/sess-1/agents/" });

    expect(
      screen.getByText("This provider subagent URL is incomplete."),
    ).toBeTruthy();
    expect(getAgentSession).not.toHaveBeenCalled();
  });

  it("reloads a running child on its own file changes and coalesces bursts", async () => {
    getAgentSession.mockResolvedValueOnce(
      childSession({ status: "running", messages: [] }),
    );
    renderPage();
    expect(await screen.findByText("Running")).toBeTruthy();
    expect(getAgentSession).toHaveBeenCalledTimes(1);

    // Another child's file does not concern this page.
    await emitChildFileChange("/native/sess-1/subagents/child-2.jsonl");
    expect(getAgentSession).toHaveBeenCalledTimes(1);

    const second = deferred<AgentSession>();
    getAgentSession.mockReturnValueOnce(second.promise);
    await emitChildFileChange();
    await waitFor(() => expect(getAgentSession).toHaveBeenCalledTimes(2));

    // A burst while that read is in flight becomes exactly one follow-up.
    await emitChildFileChange();
    await emitChildFileChange();
    act(() => {
      activityBus.emitLocal("process-state-changed", {
        type: "process-state-changed",
        sessionId: "sess-1",
        projectId: "proj-1",
        activity: "idle",
        timestamp: new Date().toISOString(),
      } as never);
    });
    expect(getAgentSession).toHaveBeenCalledTimes(2);

    getAgentSession.mockResolvedValueOnce(childSession());
    await act(async () => {
      second.resolve(
        childSession({
          status: "running",
          messages: [assistantMessage("live", "Still searching")],
        }),
      );
    });
    expect(
      await screen.findByText("Found three callers in the client"),
    ).toBeTruthy();
    expect(getAgentSession).toHaveBeenCalledTimes(3);
    expect(screen.queryByText("Running")).toBeNull();

    // Settled children stop listening.
    await emitChildFileChange();
    expect(getAgentSession).toHaveBeenCalledTimes(3);
  });

  it("settles without a final transcript row, then reads once more", async () => {
    vi.useFakeTimers();
    try {
      const tick = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      getAgentSession.mockResolvedValueOnce(
        childSession({ status: "running", messages: [] }),
      );
      renderPage();
      await tick(0);
      expect(screen.getByText("Running")).toBeTruthy();

      // The provider reports the child's end; its file never changes.
      getAgentSession.mockResolvedValueOnce(
        childSession({ status: "failed", messages: [] }),
      );
      act(() => {
        activityBus.emitLocal("session-provider-phase-changed", {
          type: "session-provider-phase-changed",
          sessionId: "sess-1",
          projectId: "proj-1",
          providerPhase: { phase: "generating" },
          timestamp: new Date().toISOString(),
        } as never);
      });
      await tick(0);
      expect(screen.queryByText("Running")).toBeNull();
      expect(screen.getByText("Failed")).toBeTruthy();
      expect(getAgentSession).toHaveBeenCalledTimes(2);

      // A last row that trailed the report, with no event to announce it.
      getAgentSession.mockResolvedValue(
        childSession({
          status: "failed",
          messages: [assistantMessage("last", "Ran out of budget")],
        }),
      );
      await tick(5_000);
      expect(screen.getByText("Ran out of budget")).toBeTruthy();
      await tick(60 * 60_000);
      expect(getAgentSession).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rereads after a change that lands during the first read", async () => {
    const first = deferred<AgentSession>();
    getAgentSession.mockReturnValueOnce(first.promise);
    renderPage();
    await emitChildFileChange();
    getAgentSession.mockResolvedValueOnce(childSession());
    await act(async () => {
      first.resolve(childSession({ status: "running", messages: [] }));
    });
    expect(
      await screen.findByText("Found three callers in the client"),
    ).toBeTruthy();
    expect(getAgentSession).toHaveBeenCalledTimes(2);
  });

  it("follows a settled child again when it gets another turn", async () => {
    getAgentSession.mockResolvedValue(childSession());
    const { rerender } = renderPage();
    expect(await screen.findByText("Completed")).toBeTruthy();
    const summarize = (fields: Record<string, unknown>) => {
      const [child] = parentRecord.current!.providerChildren as object[];
      parentRecord.current = {
        ...parentRecord.current,
        providerChildren: [{ ...child, ...fields }],
      };
      rerender();
    };
    const reads = () => getAgentSession.mock.calls.length;
    expect(reads()).toBe(1);

    // A report on the run that already ended changes nothing.
    summarize({ status: "completed" });
    expect(reads()).toBe(1);

    getAgentSession.mockResolvedValue(
      childSession({ status: "running", messages: [] }),
    );
    summarize({ status: "running" });
    expect(await screen.findByText("Running")).toBeTruthy();
    expect(reads()).toBe(2);

    // Ordinary watching is back until the new run ends.
    getAgentSession.mockResolvedValue(childSession({ status: "failed" }));
    await emitChildFileChange();
    expect(await screen.findByText("Failed")).toBeTruthy();
    expect(reads()).toBe(3);
    await emitChildFileChange();
    expect(reads()).toBe(3);

    // Without a live report, newer activity is what shows the next run.
    summarize({ status: undefined, updatedAt: "2026-12-18T10:20:00Z" });
    await waitFor(() => expect(reads()).toBe(4));
    summarize({ updatedAt: "2026-12-18T10:20:00Z" });
    expect(reads()).toBe(4);
  });

  it("keeps following a new turn whose first read failed", async () => {
    getAgentSession.mockResolvedValue(childSession());
    const { rerender } = renderPage();
    expect(await screen.findByText("Completed")).toBeTruthy();
    const reads = () => getAgentSession.mock.calls.length;

    getAgentSession.mockRejectedValueOnce(new Error("offline"));
    const [child] = parentRecord.current!.providerChildren as object[];
    parentRecord.current = {
      ...parentRecord.current,
      providerChildren: [{ ...child, status: "running" }],
    };
    rerender();
    await waitFor(() => expect(reads()).toBe(2));
    // The old transcript stays, and nothing retries by itself.
    await act(async () => {});
    expect(screen.getByText("Completed")).toBeTruthy();
    expect(reads()).toBe(2);

    getAgentSession.mockResolvedValue(
      childSession({ status: "running", messages: [] }),
    );
    await emitChildFileChange();
    expect(await screen.findByText("Running")).toBeTruthy();
    getAgentSession.mockResolvedValue(childSession({ status: "failed" }));
    await emitChildFileChange();
    expect(await screen.findByText("Failed")).toBeTruthy();
    expect(reads()).toBe(4);
    await emitChildFileChange();
    expect(reads()).toBe(4);
  });

  it("rechecks a quiet running child once, not on a loop", async () => {
    vi.useFakeTimers();
    try {
      const tick = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      getAgentSession.mockResolvedValue(
        childSession({ status: "running", messages: [] }),
      );
      renderPage();
      await tick(3 * 60_000);
      expect(getAgentSession).toHaveBeenCalledTimes(1);
      await tick(60 * 60_000);
      expect(getAgentSession).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
