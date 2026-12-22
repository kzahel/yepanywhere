// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import {
  INBOX_HIERARCHY_CAPABILITY,
  PROJECT_QUEUE_CAPABILITY,
  SESSION_CREATION_PROVENANCE_CAPABILITY,
  SESSION_LABELS_CAPABILITY,
} from "@yep-anywhere/shared";
import type { ReactElement, ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboxContent } from "../InboxContent";
import {
  createClientSummaryHostSourceKey,
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  setCurrentClientSummarySourceKey,
} from "../../lib/clientSummarySourceKey";
import { invalidateLocalStorageValues } from "../../lib/localStorageValue";

const {
  draftSessionIds,
  inboxState,
  mockRefresh,
  mockUseProjectQueues,
  mockUseProjectQueuedSessionIds,
  mockListReviewInbox,
  mockMarkSessionSeen,
  mockMarkSessionUnread,
  mockUpdateSessionMetadata,
  mockConfirmDialog,
  projectQueueItems,
  queuedSessionIds,
  versionState,
  serverSettingsState,
  runtimeState,
} = vi.hoisted(() => ({
  runtimeState: { current: null as unknown },
  draftSessionIds: new Set<string>(),
  queuedSessionIds: new Set<string>(),
  projectQueueItems: [] as Array<Record<string, unknown>>,
  mockRefresh: vi.fn(),
  mockUseProjectQueues: vi.fn(),
  mockUseProjectQueuedSessionIds: vi.fn(),
  mockListReviewInbox: vi.fn(),
  mockMarkSessionSeen: vi.fn<
    (...args: unknown[]) => Promise<{ marked: boolean }>
  >(async () => ({ marked: true })),
  mockMarkSessionUnread: vi.fn<
    (...args: unknown[]) => Promise<{ marked: boolean }>
  >(async () => ({ marked: true })),
  mockUpdateSessionMetadata: vi.fn<
    (...args: unknown[]) => Promise<{ updated: boolean }>
  >(async () => ({ updated: true })),
  mockConfirmDialog: vi.fn<(...args: unknown[]) => Promise<boolean>>(
    async () => true,
  ),
  versionState: {
    version: { capabilities: [] as string[] } as {
      capabilities?: string[];
      capabilityEncoding?: number;
      capabilityBits?: readonly (readonly [number, number])[];
      current?: string;
    },
  },
  serverSettingsState: {
    settings: {
      publicSharesEnabled: false,
      sourceReviewSubmissionsEnabled: false,
    },
  },
  inboxState: {
    needsAttention: [] as Array<Record<string, unknown>>,
    /** What settles dismissals, when it is not the shown view yet. */
    settledNeedsAttention: null as Array<Record<string, unknown>> | null,
    active: [] as Array<Record<string, unknown>>,
    recentActivity: [] as Array<Record<string, unknown>>,
    unread8h: [] as Array<Record<string, unknown>>,
    unread24h: [] as Array<Record<string, unknown>>,
    parents: {} as Record<string, Record<string, unknown>>,
    hiddenChildCounts: {} as Record<string, number>,
    loading: false,
    error: null as Error | null,
    warning: null as Error | null,
    includeHidden: false,
  },
}));

vi.mock("../../api/client", () => ({
  api: {
    listReviewInbox: (...args: unknown[]) => mockListReviewInbox(...args),
    markSessionSeen: (...args: unknown[]) => mockMarkSessionSeen(...args),
    markSessionUnread: (...args: unknown[]) => mockMarkSessionUnread(...args),
    updateSessionMetadata: (...args: unknown[]) =>
      mockUpdateSessionMetadata(...args),
  },
}));

vi.mock("../../contexts/SourceRuntimeContext", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../contexts/SourceRuntimeContext")
  >()),
  useCurrentSourceRuntime: () => runtimeState.current,
}));

vi.mock("../../lib/activityBus", () => ({
  activityBus: {
    on: () => () => {},
    onSource: () => () => {},
    emitLocal: vi.fn(),
  },
}));

vi.mock("../ui/ConfirmDialog", () => ({
  confirmDialog: (...args: unknown[]) => mockConfirmDialog(...args),
}));

vi.mock("../../contexts/InboxContext", () => ({
  useInboxContext: () => ({
    ...inboxState,
    settledNeedsAttention:
      inboxState.settledNeedsAttention ?? inboxState.needsAttention,
    inbox: {
      needsAttention: inboxState.needsAttention,
      active: inboxState.active,
      recentActivity: inboxState.recentActivity,
      unread8h: inboxState.unread8h,
      unread24h: inboxState.unread24h,
    },
    refresh: mockRefresh,
    refetch: mockRefresh,
    totalNeedsAttention: inboxState.needsAttention.length,
    totalActive: inboxState.active.length,
    totalItems:
      inboxState.needsAttention.length +
      inboxState.active.length +
      inboxState.recentActivity.length +
      inboxState.unread8h.length +
      inboxState.unread24h.length,
    enabled: true,
    setEnabled: vi.fn(),
  }),
}));

vi.mock("../../hooks/useProjectQueues", () => ({
  useProjectQueues: (projectIds: string[]) => {
    mockUseProjectQueues(projectIds);
    return {
      queuesByProject: {},
      items: projectQueueItems,
      projectStatusesByProject: {},
      recoveredSessionQueues: [],
      loading: false,
      error: null,
      mutatingItemId: null,
      mutatingDispatchState: false,
      mutatingPromoteItemId: null,
      dispatchState: { status: "running" },
      refetch: vi.fn(),
      pauseDispatch: vi.fn(),
      resumeDispatch: vi.fn(),
      promoteNow: vi.fn(),
      updateItem: vi.fn(),
      deleteItem: vi.fn(),
      retryItem: vi.fn(),
      moveItemToTop: vi.fn(),
    };
  },
}));

vi.mock("../../hooks/useVersion", () => ({
  useVersion: () => ({ version: versionState.version }),
}));

vi.mock("../../lib/clientSummaryStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/clientSummaryStore")>()),
  useDraftSessionIds: () => draftSessionIds,
  useProjectQueuedSessionIds: (projectIds: string[]) => {
    mockUseProjectQueuedSessionIds(projectIds);
    return queuedSessionIds;
  },
}));

vi.mock("../../hooks/useRemoteBasePath", () => ({
  useRemoteBasePath: () => "",
}));

vi.mock("../../hooks/useServerSettings", () => ({
  useServerSettings: () => ({
    settings: serverSettingsState.settings,
  }),
}));

vi.mock("../../hooks/usePublicShareStatus", () => ({
  usePublicShareStatus: () => ({
    status: { canCreate: false },
  }),
}));

vi.mock("../SessionListItem", () => ({
  SessionListItem: ({
    activity,
    cardMetadata,
    hasCustomTitle,
    hasDraft,
    onEditLabels,
    hasProjectQueue,
    isSelected,
    isSelectionMode,
    isStarred,
    onSelect,
    onStartSelect,
    sessionId,
    showActivityIndicator,
    title,
    titleContent,
  }: {
    activity?: string;
    cardMetadata?: ReactNode;
    hasCustomTitle?: boolean;
    hasDraft?: boolean;
    onEditLabels?: () => void;
    hasProjectQueue?: boolean;
    isSelected?: boolean;
    isSelectionMode?: boolean;
    isStarred?: boolean;
    onSelect?: (id: string, checked: boolean, shiftKey?: boolean) => void;
    onStartSelect?: (id: string) => void;
    sessionId: string;
    showActivityIndicator?: boolean;
    title: string;
    titleContent?: ReactNode;
  }) => (
    <li
      data-testid={`session-${sessionId}`}
      data-selected={isSelected ? "true" : undefined}
    >
      {isSelectionMode && onSelect ? (
        <input
          type="checkbox"
          aria-label={`Select ${title}`}
          checked={Boolean(isSelected)}
          onChange={(e) => onSelect(sessionId, e.target.checked)}
        />
      ) : null}
      {!isSelectionMode && onStartSelect ? (
        <button
          type="button"
          aria-label={`Start select ${sessionId}`}
          onClick={() => onStartSelect(sessionId)}
        />
      ) : null}
      {titleContent ?? title}
      {showActivityIndicator && activity === "in-turn" ? (
        <span data-testid={`thinking-${sessionId}`}>Thinking</span>
      ) : null}
      {hasCustomTitle ? <span>Custom</span> : null}
      {isStarred ? <span>Star</span> : null}
      {hasDraft ? <span>Draft</span> : null}
      {hasProjectQueue ? <span>Q</span> : null}
      {cardMetadata}
      {onEditLabels ? (
        <button
          type="button"
          aria-label={`Edit labels ${sessionId}`}
          onClick={onEditLabels}
        />
      ) : null}
    </li>
  ),
}));

vi.mock("../../i18n", () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

function makeInboxItem(
  sessionId: string,
  projectId: string,
): Record<string, unknown> {
  return {
    sessionId,
    projectId,
    projectName: `Project ${projectId}`,
    sessionTitle: `Session ${sessionId}`,
    updatedAt: "2026-06-28T00:00:00.000Z",
    hasUnread: true,
  };
}

function makeProject(projectId: string) {
  return {
    id: projectId,
    path: `/tmp/${projectId}`,
    name: `Project ${projectId}`,
    sessionCount: 0,
    activeOwnedCount: 0,
    activeExternalCount: 0,
    lastActivity: null,
  };
}

function makeProjectQueueItem(
  itemId: string,
  projectId: string,
  messagePreview: string,
): Record<string, unknown> {
  return {
    id: itemId,
    projectId,
    target: { type: "new-session" },
    messagePreview,
    message: { text: messagePreview },
    createdAt: "2026-06-28T00:00:00.000Z",
    updatedAt: "2026-06-28T00:00:00.000Z",
    status: "queued",
    attachmentCount: 0,
  };
}

function fakeRuntime(sourceKey: string) {
  let settle: (() => void) | undefined;
  const runtime = {
    sourceKey,
    transport: {
      fetch: vi.fn(
        () =>
          new Promise((resolve) => {
            settle = () => resolve({ updated: true });
          }),
      ),
    },
    summary: { reportSessionCollectionMetadataChanged: vi.fn() },
    settle: () => settle?.(),
  };
  return runtime;
}

function renderInbox(ui: ReactElement) {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

describe("InboxContent", () => {
  beforeEach(() => {
    localStorage.clear();
    invalidateLocalStorageValues();
    setCurrentClientSummarySourceKey(LOCAL_CLIENT_SUMMARY_SOURCE_KEY);
    inboxState.needsAttention = [];
    inboxState.settledNeedsAttention = null;
    inboxState.active = [];
    inboxState.recentActivity = [];
    inboxState.unread8h = [];
    inboxState.unread24h = [];
    inboxState.parents = {};
    inboxState.hiddenChildCounts = {};
    inboxState.loading = false;
    inboxState.error = null;
    inboxState.warning = null;
    inboxState.includeHidden = false;
    runtimeState.current = fakeRuntime(LOCAL_CLIENT_SUMMARY_SOURCE_KEY);
    projectQueueItems.length = 0;
    versionState.version = { capabilities: [PROJECT_QUEUE_CAPABILITY] };
    serverSettingsState.settings = {
      publicSharesEnabled: false,
      sourceReviewSubmissionsEnabled: false,
    };
    draftSessionIds.clear();
    queuedSessionIds.clear();
    mockRefresh.mockReset();
    mockUseProjectQueues.mockReset();
    mockUseProjectQueuedSessionIds.mockReset();
    mockListReviewInbox.mockReset();
    mockListReviewInbox.mockResolvedValue({ items: [] });
    mockUpdateSessionMetadata.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function selectCreatedVia(option: string) {
    fireEvent.click(screen.getByRole("button", { name: "filterByLabel" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: option }));
  }

  it("keeps healthy sessions visible beside a catalogue warning and suppresses a misleading empty state", () => {
    inboxState.warning = new Error("Some folders could not be matched");
    inboxState.active = [makeInboxItem("healthy", "one")];
    const view = renderInbox(<InboxContent />);
    expect(screen.getByTestId("session-healthy")).toBeTruthy();
    expect(screen.getByText("inboxIncompleteWarning")).toBeTruthy();
    inboxState.active = [];
    view.rerender(
      <MemoryRouter>
        <InboxContent />
      </MemoryRouter>,
    );
    expect(screen.queryByText("inboxEmptyTitle")).toBeNull();
    inboxState.warning = null;
    view.rerender(
      <MemoryRouter>
        <InboxContent />
      </MemoryRouter>,
    );
    expect(screen.queryByText("inboxIncompleteWarning")).toBeNull();
    expect(screen.getByText("inboxEmptyTitle")).toBeTruthy();
  });

  it("combines creation and project filters across tiers and remembers each source", () => {
    versionState.version = {
      capabilities: [
        PROJECT_QUEUE_CAPABILITY,
        SESSION_CREATION_PROVENANCE_CAPABILITY,
      ],
    };
    for (const tier of [
      "needsAttention",
      "active",
      "recentActivity",
      "unread8h",
      "unread24h",
    ] as const) {
      inboxState[tier] = [
        {
          ...makeInboxItem(`${tier}-web`, "one"),
          creationProvenance: { surface: "web" },
        },
        {
          ...makeInboxItem(`${tier}-desktop`, "one"),
          creationProvenance: { surface: "desktop" },
        },
        {
          ...makeInboxItem(`${tier}-api`, "one"),
          creationProvenance: { surface: "api" },
        },
        makeInboxItem(`${tier}-unknown`, "one"),
        {
          ...makeInboxItem(`${tier}-other-project`, "two"),
          creationProvenance: { surface: "web" },
        },
      ];
    }
    const first = renderInbox(<InboxContent projectId="one" />);
    selectCreatedVia("inboxStartedViaUi");
    expect(screen.getAllByTestId(/^session-/)).toHaveLength(10);
    expect(screen.queryByTestId("session-active-other-project")).toBeNull();
    expect(screen.queryByTestId("session-active-api")).toBeNull();
    expect(screen.getByTestId("session-active-desktop")).toBeTruthy();
    first.unmount();
    renderInbox(<InboxContent projectId="one" />);
    expect(screen.getAllByTestId(/^session-/)).toHaveLength(10);
    expect(localStorage.getItem("yep-anywhere-inbox-created-via:local")).toBe(
      "ui",
    );

    act(() =>
      setCurrentClientSummarySourceKey(
        createClientSummaryHostSourceKey("second"),
      ),
    );
    expect(screen.getAllByTestId(/^session-/)).toHaveLength(20);
    selectCreatedVia("inboxStartedViaApi");
    expect(screen.getAllByTestId(/^session-/)).toHaveLength(5);
    expect(screen.getByTestId("session-active-api")).toBeTruthy();
    act(() =>
      setCurrentClientSummarySourceKey(LOCAL_CLIENT_SUMMARY_SOURCE_KEY),
    );
    expect(screen.getAllByTestId(/^session-/)).toHaveLength(10);
    selectCreatedVia("inboxStartedViaUnspecified");
    expect(screen.getAllByTestId(/^session-/)).toHaveLength(5);
    expect(screen.getByTestId("session-active-unknown")).toBeTruthy();
    selectCreatedVia("inboxAllSessions");
    expect(screen.getAllByTestId(/^session-/)).toHaveLength(20);
  });

  it("ignores a saved filter on unsupported servers without overwriting it", () => {
    localStorage.setItem("yep-anywhere-inbox-created-via:local", "api");
    invalidateLocalStorageValues();
    inboxState.active = [makeInboxItem("external", "one")];
    const view = renderInbox(<InboxContent />);
    expect(screen.getByTestId("session-external")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "filterByLabel" })).toBeNull();
    expect(localStorage.getItem("yep-anywhere-inbox-created-via:local")).toBe(
      "api",
    );
    versionState.version = {
      capabilities: [SESSION_CREATION_PROVENANCE_CAPABILITY],
    };
    view.rerender(
      <MemoryRouter>
        <InboxContent />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("session-external")).toBeNull();
    expect(screen.getByText("inboxFilteredEmptyTitle")).toBeTruthy();
  });

  it("defaults invalid storage to All and keeps filtering when storage fails", () => {
    localStorage.setItem(
      "yep-anywhere-inbox-created-via:local",
      "future-filter",
    );
    invalidateLocalStorageValues();
    versionState.version = {
      capabilities: [SESSION_CREATION_PROVENANCE_CAPABILITY],
    };
    inboxState.active = [makeInboxItem("external", "one")];
    const first = renderInbox(<InboxContent />);
    expect(screen.getByTestId("session-external")).toBeTruthy();
    first.unmount();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    invalidateLocalStorageValues();
    renderInbox(<InboxContent />);
    expect(screen.getByTestId("session-external")).toBeTruthy();
    selectCreatedVia("inboxStartedViaUi");
    expect(screen.queryByTestId("session-external")).toBeNull();
    expect(screen.getByText("inboxFilteredEmptyTitle")).toBeTruthy();
    selectCreatedVia("inboxAllSessions");
    expect(screen.getByTestId("session-external")).toBeTruthy();
  });

  it("marks inbox rows with Project Queue items from store decorations", () => {
    inboxState.needsAttention = [
      makeInboxItem("queued-session", "project-1"),
      makeInboxItem("plain-session", "project-2"),
    ];
    draftSessionIds.add("plain-session");
    queuedSessionIds.add("queued-session");

    renderInbox(<InboxContent />);

    expect(mockUseProjectQueues).toHaveBeenCalledWith([
      "project-1",
      "project-2",
    ]);
    expect(mockUseProjectQueuedSessionIds).toHaveBeenCalledWith([
      "project-1",
      "project-2",
    ]);
    expect(screen.getByTestId("session-queued-session").textContent).toContain(
      "Q",
    );
    expect(screen.getByTestId("session-plain-session").textContent).toContain(
      "Draft",
    );
    expect(
      screen.getByTestId("session-plain-session").textContent,
    ).not.toContain("Q");
  });

  it("feeds only the visible filtered projects into queue decorations", () => {
    inboxState.needsAttention = [
      makeInboxItem("visible-session", "project-1"),
      makeInboxItem("hidden-session", "project-2"),
    ];

    renderInbox(<InboxContent projectId="project-1" />);

    expect(mockUseProjectQueues).toHaveBeenCalledWith(["project-1"]);
    expect(mockUseProjectQueuedSessionIds).toHaveBeenCalledWith(["project-1"]);
    expect(screen.getByTestId("session-visible-session")).toBeTruthy();
    expect(screen.queryByTestId("session-hidden-session")).toBe(null);
  });

  it("renders custom titles from inbox-only rows", () => {
    inboxState.needsAttention = [
      {
        ...makeInboxItem("renamed-session", "project-1"),
        sessionTitle: "Generated title",
        customTitle: "Renamed title",
      },
    ];

    renderInbox(<InboxContent />);

    expect(screen.getByTestId("session-renamed-session").textContent).toContain(
      "Renamed title",
    );
    expect(screen.getByTestId("session-renamed-session").textContent).toContain(
      "Custom",
    );
    expect(
      screen.getByTestId("session-renamed-session").textContent,
    ).not.toContain("Generated title");
  });

  it("does not restate the visible Refresh label in a title", () => {
    renderInbox(<InboxContent />);

    expect(
      screen
        .getByRole("button", { name: "inboxRefresh" })
        .getAttribute("title"),
    ).toBeNull();
  });

  it("passes starred state through to inbox rows", () => {
    inboxState.needsAttention = [
      {
        ...makeInboxItem("starred-session", "project-1"),
        isStarred: true,
      },
    ];

    renderInbox(<InboxContent />);

    expect(screen.getByTestId("session-starred-session").textContent).toContain(
      "Star",
    );
  });

  it("shows the active thinking indicator for real running inbox rows", () => {
    inboxState.active = [
      {
        ...makeInboxItem("running-session", "project-1"),
        activity: "in-turn",
      },
    ];

    renderInbox(<InboxContent />);

    expect(screen.getByTestId("thinking-running-session")).toBeTruthy();
  });

  it("hides the active thinking indicator for queue-only inbox rows", () => {
    inboxState.active = [
      {
        ...makeInboxItem("queued-session", "project-1"),
        activity: "in-turn",
        activityInferredFromInboxTier: true,
      },
    ];
    queuedSessionIds.add("queued-session");

    renderInbox(<InboxContent />);

    expect(screen.getByTestId("session-queued-session").textContent).toContain(
      "Q",
    );
    expect(screen.queryByTestId("thinking-queued-session")).toBe(null);
  });

  it("renders pending new-session Project Queue items in Active", () => {
    projectQueueItems.push(
      makeProjectQueueItem("queue-new-session", "project-1", "Build the docs"),
    );

    renderInbox(<InboxContent projects={[makeProject("project-1")]} />);

    expect(mockUseProjectQueues).toHaveBeenCalledWith(["project-1"]);
    expect(screen.getByText("Build the docs")).toBeTruthy();
    const targetLabel = screen.getByText("projectQueueTargetNewSession");
    expect(targetLabel.parentElement?.textContent).toContain("Q");
    expect(screen.getAllByText("projectQueueTargetNewSession")).toHaveLength(1);
    expect(screen.getByText("projectQueueStatusQueued")).toBeTruthy();

    const link = screen.getByRole("link", { name: /Build the docs/ });
    expect(link.getAttribute("href")).toBe(
      "/projects?queueItem=queue-new-session",
    );
  });

  it("maps the closed queue status union to explicit module classes", () => {
    const queued = makeProjectQueueItem("queue-queued", "project-1", "Queued");
    const dispatching = makeProjectQueueItem(
      "queue-dispatching",
      "project-1",
      "Dispatching",
    );
    dispatching.status = "dispatching";
    const failed = makeProjectQueueItem("queue-failed", "project-1", "Failed");
    failed.status = "failed";
    projectQueueItems.push(queued, dispatching, failed);

    const { container } = renderInbox(
      <InboxContent projects={[makeProject("project-1")]} />,
    );

    const itemFor = (id: string) => {
      const el = container.querySelector(
        `[data-inbox-project-queue-item-id="${id}"]`,
      );
      if (!el) throw new Error(`missing queue item ${id}`);
      return el;
    };
    const statusOf = (id: string) => {
      const el = itemFor(id).querySelector(
        "a > span:last-of-type > span:last-child",
      );
      if (!el) throw new Error(`missing status pill for ${id}`);
      return el;
    };

    // Every rendered class must resolve; a missing module key would leave
    // "undefined" in the class list.
    for (const id of ["queue-queued", "queue-dispatching", "queue-failed"]) {
      expect(itemFor(id).className).not.toContain("undefined");
      expect(statusOf(id).className).not.toContain("undefined");
    }

    const tokens = (el: Element) =>
      el.className.split(/\s+/).filter(Boolean).length;

    // Only `failed` carries an item modifier; `queued` and `dispatching`
    // have no item-level rule in the stylesheet.
    expect(tokens(itemFor("queue-failed"))).toBe(
      tokens(itemFor("queue-queued")) + 1,
    );
    expect(tokens(itemFor("queue-dispatching"))).toBe(
      tokens(itemFor("queue-queued")),
    );

    // The status pill has a modifier for `failed` and `dispatching` only.
    expect(tokens(statusOf("queue-failed"))).toBe(
      tokens(statusOf("queue-queued")) + 1,
    );
    expect(tokens(statusOf("queue-dispatching"))).toBe(
      tokens(statusOf("queue-queued")) + 1,
    );
    expect(statusOf("queue-failed").className).not.toBe(
      statusOf("queue-dispatching").className,
    );
  });

  it("renders capability-gated unread review outcome cards", async () => {
    versionState.version = {
      current: "0.7.1",
      capabilityEncoding: 1,
      capabilityBits: [],
    };
    serverSettingsState.settings = {
      publicSharesEnabled: false,
      sourceReviewSubmissionsEnabled: true,
    };
    mockListReviewInbox.mockResolvedValue({
      items: [
        {
          projectId: "project-1",
          projectName: "Project one",
          submissionId: "submission-1",
          name: "Compatibility review",
          targetSessionId: "session-1",
          responseRevision: 1,
          outcomes: [
            {
              siteId: "site-1",
              entryId: "entry-1",
              path: "src/a.ts",
              submissionId: "submission-1",
              disposition: "wont_fix",
              text: "The stable protocol still needs this field.",
              observedAt: "2026-08-01T00:00:00Z",
              responseHash: "a".repeat(64),
              sessionId: "session-1",
            },
          ],
        },
      ],
    });

    renderInbox(<InboxContent projects={[makeProject("project-1")]} />);

    expect(
      await screen.findByText("The stable protocol still needs this field."),
    ).toBeTruthy();
    expect(screen.getByText("sourceReviewOutcomeNoChange")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Compatibility review" })
        .getAttribute("href"),
    ).toBe(
      "/git-status?projectId=project-1&tab=reviews&submission=submission-1",
    );
    expect(
      screen
        .getByRole("link", { name: "sourceReviewOutcomeSession" })
        .getAttribute("href"),
    ).toBe("/projects/project-1/sessions/session-1");
  });

  it("supports tier selection, bulk Mark read with Undo, and active-archive confirmation", async () => {
    mockMarkSessionSeen.mockClear();
    mockMarkSessionUnread.mockClear();
    mockUpdateSessionMetadata.mockClear();
    mockConfirmDialog.mockClear();
    mockRefresh.mockClear();

    inboxState.active = [
      { ...makeInboxItem("act-1", "project-1"), activity: "in-turn" },
    ];
    inboxState.unread8h = [
      makeInboxItem("u1", "project-1"),
      makeInboxItem("u2", "project-1"),
    ];

    renderInbox(<InboxContent projects={[makeProject("project-1")]} />);

    // Enter selection mode from toolbar and select the entire Unread (8h) tier.
    fireEvent.click(screen.getByRole("button", { name: "inboxSelect" }));
    const selectTierButtons = screen.getAllByRole("button", {
      name: "inboxSelectTier",
    });
    // Second Select tier button belongs to Unread (8h) (first is Active).
    fireEvent.click(selectTierButtons[1]!);

    expect(screen.getByText("bulkSelectedCount")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "bulkMarkRead" }));
    });

    expect(mockMarkSessionSeen).toHaveBeenCalledWith("u1");
    expect(mockMarkSessionSeen).toHaveBeenCalledWith("u2");
    expect(mockRefresh).toHaveBeenCalled();
    // Selection exits and Undo banner appears.
    expect(
      screen.queryByRole("button", { name: "inboxSelectDone" }),
    ).toBeNull();
    expect(screen.getByText("inboxBulkMarkedReadMany")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "inboxUndo" }));
    });
    expect(mockMarkSessionUnread).toHaveBeenCalledWith("u1");
    expect(mockMarkSessionUnread).toHaveBeenCalledWith("u2");

    // Archiving an active session prompts for confirmation and aborts on cancel.
    mockConfirmDialog.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Start select act-1" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "bulkArchive" }));
    });
    expect(mockConfirmDialog).toHaveBeenCalledTimes(1);
    expect(mockUpdateSessionMetadata).not.toHaveBeenCalled();
  });

  it("prunes vanished rows from selection when the project filter hides them", async () => {
    mockMarkSessionSeen.mockClear();
    inboxState.unread8h = [
      makeInboxItem("p1-s1", "project-1"),
      makeInboxItem("p2-s1", "project-2"),
    ];

    const view = renderInbox(
      <InboxContent
        projects={[makeProject("project-1"), makeProject("project-2")]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "inboxSelect" }));
    fireEvent.click(screen.getByRole("button", { name: "inboxSelectTier" }));

    // Narrow to project-1: p2-s1 disappears and must not be mutated.
    view.rerender(
      <MemoryRouter>
        <InboxContent
          projectId="project-1"
          projects={[makeProject("project-1"), makeProject("project-2")]}
        />
      </MemoryRouter>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "bulkMarkRead" }));
    });

    expect(mockMarkSessionSeen).toHaveBeenCalledTimes(1);
    expect(mockMarkSessionSeen).toHaveBeenCalledWith("p1-s1");
  });

  it("records Undo for succeeded rows on partial failure and keeps pruned keys cleared on return", async () => {
    mockMarkSessionSeen.mockClear();
    mockMarkSessionUnread.mockClear();
    inboxState.unread8h = [
      makeInboxItem("ok-1", "project-1"),
      makeInboxItem("fail-2", "project-2"),
    ];

    const view = renderInbox(
      <InboxContent
        projects={[makeProject("project-1"), makeProject("project-2")]}
      />,
    );

    // Select both, hide fail-2 via project filter, then restore all projects:
    // fail-2 must remain pruned rather than resurrecting as selected.
    fireEvent.click(screen.getByRole("button", { name: "inboxSelect" }));
    fireEvent.click(screen.getByRole("button", { name: "inboxSelectTier" }));
    view.rerender(
      <MemoryRouter>
        <InboxContent
          projectId="project-1"
          projects={[makeProject("project-1"), makeProject("project-2")]}
        />
      </MemoryRouter>,
    );
    view.rerender(
      <MemoryRouter>
        <InboxContent
          projects={[makeProject("project-1"), makeProject("project-2")]}
        />
      </MemoryRouter>,
    );
    expect(
      screen.getByTestId("session-fail-2").getAttribute("data-selected"),
    ).toBeNull();

    // Now select both again and fail only fail-2: ok-1 still gets Undo and fail-2 stays selected.
    fireEvent.click(
      screen.getByRole("button", { name: "inboxSelectTierRest" }),
    );
    mockMarkSessionSeen.mockImplementation(async (id: unknown) => {
      if (id === "fail-2") throw new Error("disk busy");
      return { marked: true };
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "bulkMarkRead" }));
    });

    expect(screen.getByText("inboxBulkMarkedReadOne")).toBeTruthy();
    expect(screen.getByText("inboxBulkActionPartialFailed")).toBeTruthy();
    expect(
      screen.getByTestId("session-fail-2").getAttribute("data-selected"),
    ).toBe("true");
    expect(
      screen.getByTestId("session-ok-1").getAttribute("data-selected"),
    ).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "inboxUndo" }));
    });
    expect(mockMarkSessionUnread).toHaveBeenCalledTimes(1);
    expect(mockMarkSessionUnread).toHaveBeenCalledWith("ok-1");
  });

  describe("grouped view", () => {
    const MODE_KEY = "yep-anywhere-inbox-hierarchy-mode:local";
    const row = (
      sessionId: string,
      createdBySessionId?: string,
      extra: Record<string, unknown> = {},
    ) => ({
      ...makeInboxItem(sessionId, "one"),
      ...(createdBySessionId ? { createdBySessionId } : {}),
      ...extra,
    });
    const inTurn = { activity: "in-turn" };
    const approval = { pendingInputType: "tool-approval" };
    const radio = (name: string) => screen.getByRole("radio", { name });
    const tree = (rootId: string) => {
      const card = document.querySelector<HTMLElement>(
        `[data-inbox-tree="${rootId}"]`,
      );
      if (!card) throw new Error(`no tree for ${rootId}`);
      return card;
    };
    const disclosure = (rootId: string) =>
      within(tree(rootId)).getByRole("button", { name: /inboxChildrenOf/ });
    const children = () =>
      [...document.querySelectorAll("[data-inbox-tree-child]")].map((child) =>
        child.getAttribute("data-inbox-tree-child"),
      );
    const topLevel = () =>
      screen
        .queryAllByTestId(/^session-/)
        .map((element) => element.getAttribute("data-testid"));
    const rerenderInbox = (
      view: ReturnType<typeof renderInbox>,
      ui: ReactElement = <InboxContent />,
    ) => view.rerender(<MemoryRouter>{ui}</MemoryRouter>);

    beforeEach(() => {
      versionState.version = { capabilities: [INBOX_HIERARCHY_CAPABILITY] };
    });

    it("ships Flat, then remembers Grouped for this source only", () => {
      inboxState.active = [row("child", "boss", inTurn)];
      inboxState.parents = { boss: row("boss") };
      const view = renderInbox(<InboxContent />);
      expect(radio("inboxLayoutFlat").getAttribute("aria-checked")).toBe(
        "true",
      );
      expect(topLevel()).toEqual(["session-child"]);
      expect(localStorage.getItem(MODE_KEY)).toBeNull();
      expect(
        screen.queryByRole("button", { name: "inboxExpandAll" }),
      ).toBeNull();

      fireEvent.click(radio("inboxLayoutGrouped"));
      expect(topLevel()).toEqual(["session-boss"]);
      expect(tree("boss").textContent).toContain("inboxParentIdle");
      expect(localStorage.getItem(MODE_KEY)).toBe("grouped");
      view.unmount();
      renderInbox(<InboxContent />);
      expect(topLevel()).toEqual(["session-boss"]);

      act(() =>
        setCurrentClientSummarySourceKey(
          createClientSummaryHostSourceKey("second"),
        ),
      );
      expect(topLevel()).toEqual(["session-child"]);
    });

    it("stays Flat without the capability and keeps the saved choice", () => {
      localStorage.setItem(MODE_KEY, "grouped");
      invalidateLocalStorageValues();
      versionState.version = { capabilities: [] };
      inboxState.active = [
        row("boss", undefined, inTurn),
        row("child", "boss"),
      ];
      renderInbox(<InboxContent />);
      expect(topLevel()).toEqual(["session-boss", "session-child"]);
      expect(
        screen.queryByRole("radio", { name: "inboxLayoutGrouped" }),
      ).toBeNull();
      expect(localStorage.getItem(MODE_KEY)).toBe("grouped");
    });

    it("opens trees singly and together, with real links to the children", () => {
      localStorage.setItem(MODE_KEY, "grouped");
      invalidateLocalStorageValues();
      inboxState.active = [
        row("a", undefined, inTurn),
        row("a1", "a", inTurn),
        row("b", undefined, inTurn),
        row("b1", "b", inTurn),
        row("alone", undefined, inTurn),
      ];
      inboxState.recentActivity = [row("a2", "a")];
      inboxState.hiddenChildCounts = { a: 3 };
      renderInbox(<InboxContent />);
      expect(children()).toEqual([]);
      expect(document.querySelectorAll("[data-inbox-tree]")).toHaveLength(2);

      fireEvent.click(disclosure("a"));
      expect(disclosure("a").getAttribute("aria-expanded")).toBe("true");
      expect(children()).toEqual(["a1", "a2"]);
      expect(tree("a").textContent).toContain("inboxChildDoneUnread");
      expect(tree("a").textContent).toContain("inboxChildrenHiddenNoteMany");
      expect(
        within(tree("a"))
          .getByRole("link", { name: /Session a1/ })
          .getAttribute("href"),
      ).toBe("/projects/one/sessions/a1");
      // The finished child also keeps its own Recent Activity row.
      expect(topLevel()).toContain("session-a2");

      fireEvent.click(screen.getByRole("button", { name: "inboxExpandAll" }));
      expect(children()).toEqual(["a1", "a2", "b1"]);
      fireEvent.click(screen.getByRole("button", { name: "inboxCollapseAll" }));
      expect(children()).toEqual([]);
    });

    it("opens a tree whose child needs input, until collapsed for that child", () => {
      localStorage.setItem(MODE_KEY, "grouped");
      invalidateLocalStorageValues();
      inboxState.active = [
        row("boss", undefined, inTurn),
        row("one", "boss", inTurn),
        row("two", "boss", inTurn),
      ];
      const view = renderInbox(<InboxContent />);
      expect(children()).toEqual([]);

      const [boss, one, two] = inboxState.active;
      inboxState.needsAttention = [{ ...one, ...approval }];
      inboxState.active = [boss!, two!];
      rerenderInbox(view);
      expect(children()).toEqual(["one", "two"]);

      fireEvent.click(disclosure("boss"));
      expect(children()).toEqual([]);
      rerenderInbox(view);
      expect(children()).toEqual([]);

      const asking = (...rows: Array<Record<string, unknown>>) => {
        inboxState.needsAttention = rows.map((item) => ({
          ...item,
          ...approval,
        }));
        inboxState.active = [boss!, one!, two!].filter(
          (item) => !rows.includes(item),
        );
        rerenderInbox(view);
      };
      // Another child asking is news. One of two being answered is not.
      asking(one!, two!);
      expect(children()).toEqual(["one", "two"]);
      fireEvent.click(disclosure("boss"));
      asking(one!);
      expect(children()).toEqual([]);
      // The same child asking again is.
      asking();
      expect(children()).toEqual([]);
      asking(one!);
      expect(children()).toEqual(["one", "two"]);
    });

    it("keeps a dismissal while the request waits, whatever hides the child", () => {
      localStorage.setItem(MODE_KEY, "grouped");
      invalidateLocalStorageValues();
      inboxState.needsAttention = [row("one", "boss", approval)];
      inboxState.parents = { boss: row("boss") };
      const view = renderInbox(<InboxContent />);
      expect(children()).toEqual(["one"]);
      fireEvent.click(disclosure("boss"));
      expect(children()).toEqual([]);

      rerenderInbox(view, <InboxContent projectId="two" />);
      expect(topLevel()).toEqual([]);
      rerenderInbox(view);
      expect(children()).toEqual([]);

      fireEvent.click(radio("inboxLayoutFlat"));
      expect(topLevel()).toEqual(["session-one"]);
      fireEvent.click(radio("inboxLayoutGrouped"));
      expect(children()).toEqual([]);

      // Show hidden starts from the rows it had when last on.
      const asking = inboxState.needsAttention;
      inboxState.settledNeedsAttention = asking;
      inboxState.needsAttention = [];
      inboxState.includeHidden = true;
      rerenderInbox(view);
      inboxState.needsAttention = asking;
      rerenderInbox(view);
      expect(children()).toEqual([]);

      // An approval that turns straight into a question is a new request.
      inboxState.settledNeedsAttention = null;
      inboxState.needsAttention = [
        row("one", "boss", { pendingInputType: "user-question" }),
      ];
      rerenderInbox(view);
      expect(children()).toEqual(["one"]);
    });

    it("shows a running creator past its tier's cap as running, and confirms archiving it", async () => {
      mockConfirmDialog.mockClear();
      mockConfirmDialog.mockResolvedValueOnce(false);
      localStorage.setItem(MODE_KEY, "grouped");
      invalidateLocalStorageValues();
      inboxState.active = [
        ...Array.from({ length: 19 }, (_, index) =>
          row(`busy-${index}`, undefined, inTurn),
        ),
        row("child", "boss", inTurn),
      ];
      inboxState.parents = {
        boss: row("boss", undefined, {
          ...inTurn,
          providerPhase: { phase: "generating" },
        }),
      };
      const view = renderInbox(<InboxContent />);
      expect(tree("boss").textContent).not.toContain("inboxParentIdle");

      fireEvent.click(
        screen.getByRole("button", { name: "Start select boss" }),
      );
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "bulkArchive" }));
      });
      expect(mockConfirmDialog).toHaveBeenCalledTimes(1);
      expect(mockUpdateSessionMetadata).not.toHaveBeenCalled();

      const phase = { ...inTurn, providerPhase: { phase: "background" } };
      inboxState.parents = { boss: row("boss", undefined, phase) };
      rerenderInbox(view);
      expect(tree("boss").textContent).toContain("inboxParentBackground");
      inboxState.parents = { boss: row("boss", undefined, approval) };
      rerenderInbox(view);
      expect(tree("boss").textContent).toContain("inboxBadgeApproval");
      expect(tree("boss").textContent).not.toContain("inboxParent");
    });

    it("keeps a creator that Inbox visibility hides out, unless it asks or hidden rows show", () => {
      localStorage.setItem(MODE_KEY, "grouped");
      invalidateLocalStorageValues();
      const parent = (extra: Record<string, unknown>) => {
        inboxState.parents = { boss: row("boss", undefined, extra) };
      };
      inboxState.active = [row("child", "boss", inTurn)];
      parent({ inboxVisibility: "attention-only" });
      const view = renderInbox(<InboxContent />);
      expect(topLevel()).toEqual(["session-child"]);
      // Running does not make it eligible; only asking for input does.
      parent({ inboxVisibility: "attention-only", ...inTurn });
      rerenderInbox(view);
      expect(topLevel()).toEqual(["session-child"]);
      parent({ inboxVisibility: "attention-only", ...approval });
      rerenderInbox(view);
      expect(topLevel()).toEqual(["session-boss"]);

      parent({ inboxVisibility: "attention-only" });
      inboxState.includeHidden = true;
      rerenderInbox(view);
      expect(topLevel()).toEqual(["session-boss"]);

      // Hide when done: a running child does not bring an idle creator back.
      inboxState.includeHidden = false;
      parent({ inboxVisibility: "active-only", activity: "idle" });
      rerenderInbox(view);
      expect(topLevel()).toEqual(["session-child"]);
      inboxState.includeHidden = true;
      rerenderInbox(view);
      expect(topLevel()).toEqual(["session-boss"]);
      // One still working, but past its tier's cap, is not done.
      inboxState.includeHidden = false;
      for (const own of [
        inTurn,
        { ...inTurn, providerPhase: { phase: "background" } },
        approval,
      ]) {
        parent({ inboxVisibility: "active-only", ...own });
        rerenderInbox(view);
        expect(topLevel()).toEqual(["session-boss"]);
      }
    });

    it("filters parents like any row and shows none without its children", () => {
      localStorage.setItem(MODE_KEY, "grouped");
      invalidateLocalStorageValues();
      inboxState.active = [
        row("child", "boss", inTurn),
        { ...makeInboxItem("elsewhere", "two"), createdBySessionId: "boss" },
      ];
      inboxState.parents = { boss: row("boss") };
      const view = renderInbox(<InboxContent projectId="two" />);
      expect(topLevel()).toEqual(["session-elsewhere"]);
      rerenderInbox(view, <InboxContent projectId="one" />);
      expect(topLevel()).toEqual(["session-boss"]);
      expect(tree("boss").textContent).toContain("Session child");
      inboxState.active = [];
      rerenderInbox(view, <InboxContent projectId="one" />);
      expect(topLevel()).toEqual([]);
      expect(screen.getByText("inboxEmptyTitle")).toBeTruthy();
    });

    it("selects cards but not nested children, once per session", async () => {
      mockMarkSessionSeen.mockClear();
      mockMarkSessionSeen.mockImplementation(async () => ({ marked: true }));
      mockConfirmDialog.mockClear();
      localStorage.setItem(MODE_KEY, "grouped");
      invalidateLocalStorageValues();
      inboxState.active = [row("child", "boss", inTurn)];
      inboxState.recentActivity = [row("done", "boss")];
      inboxState.parents = { boss: row("boss") };
      renderInbox(<InboxContent />);
      fireEvent.click(screen.getByRole("button", { name: "inboxSelect" }));
      expect(screen.getAllByRole("checkbox")).toHaveLength(2);
      for (const button of screen.getAllByRole("button", {
        name: "inboxSelectTier",
      }))
        fireEvent.click(button);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "bulkMarkRead" }));
      });
      expect(mockMarkSessionSeen.mock.calls).toEqual([["boss"], ["done"]]);

      // Archiving the idle parent stops no process, so it needs no warning.
      fireEvent.click(
        screen.getByRole("button", { name: "Start select boss" }),
      );
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "bulkArchive" }));
      });
      expect(mockConfirmDialog).not.toHaveBeenCalled();
      expect(mockUpdateSessionMetadata).toHaveBeenCalledWith("boss", {
        archived: true,
      });
    });
  });

  describe("active project pills", () => {
    const projects = ["one", "two", "three"].map(makeProject);
    const pills = () =>
      within(
        screen.getByRole("radiogroup", { name: "inboxProjectPills" }),
      ).getAllByRole("radio");

    it("offers projects with sessions, whatever is selected, beside the dropdown", () => {
      const onProjectChange = vi.fn();
      inboxState.active = [makeInboxItem("a", "two")];
      inboxState.unread24h = [makeInboxItem("b", "one")];
      const view = renderInbox(
        <InboxContent projects={projects} onProjectChange={onProjectChange} />,
      );
      expect(pills().map((pill) => pill.textContent)).toEqual([
        "inboxProjectPillsAll",
        "Project one",
        "Project two",
      ]);
      expect(
        screen.getByRole("button", { name: "filterByLabel" }),
      ).toBeTruthy();
      fireEvent.click(pills()[2]!);
      expect(onProjectChange).toHaveBeenLastCalledWith("two");

      // The selected project stays, with no rows, until it is cleared.
      view.rerender(
        <MemoryRouter>
          <InboxContent
            projects={projects}
            projectId="three"
            onProjectChange={onProjectChange}
          />
        </MemoryRouter>,
      );
      expect(pills().map((pill) => pill.textContent)).toEqual([
        "inboxProjectPillsAll",
        "Project one",
        "Project three",
        "Project two",
      ]);
      expect(pills()[2]!.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(pills()[0]!);
      expect(onProjectChange).toHaveBeenLastCalledWith(undefined);
    });

    it("offers no project that only an idle parent belongs to", () => {
      localStorage.setItem(
        "yep-anywhere-inbox-hierarchy-mode:local",
        "grouped",
      );
      invalidateLocalStorageValues();
      versionState.version = { capabilities: [INBOX_HIERARCHY_CAPABILITY] };
      inboxState.active = [
        { ...makeInboxItem("child", "two"), createdBySessionId: "boss" },
      ];
      inboxState.parents = { boss: makeInboxItem("boss", "one") };
      const labels = () => pills().map((pill) => pill.textContent);
      const view = renderInbox(
        <InboxContent projects={projects} onProjectChange={vi.fn()} />,
      );
      expect(document.querySelector('[data-inbox-tree="boss"]')).toBeTruthy();
      expect(labels()).toEqual(["inboxProjectPillsAll", "Project two"]);

      // Selected some other way, it stays on offer and says why it is empty.
      view.rerender(
        <MemoryRouter>
          <InboxContent
            projects={projects}
            projectId="one"
            onProjectChange={vi.fn()}
          />
        </MemoryRouter>,
      );
      expect(labels()).toEqual([
        "inboxProjectPillsAll",
        "Project one",
        "Project two",
      ]);
      expect(screen.getByText("inboxEmptyTitle")).toBeTruthy();
      expect(screen.getByText("inboxEmptyDescriptionProject")).toBeTruthy();
    });

    it("keeps the busiest projects past the limit and hides on a project's own Inbox", () => {
      inboxState.active = Array.from({ length: 12 }, (_, index) =>
        makeInboxItem(`s${index}`, `p${String(index).padStart(2, "0")}`),
      );
      inboxState.recentActivity = [makeInboxItem("busy", "p11")];
      const view = renderInbox(
        <InboxContent projects={projects} onProjectChange={vi.fn()} />,
      );
      expect(pills()).toHaveLength(9);
      expect(pills().at(-1)!.textContent).toBe("Project p11");
      view.rerender(
        <MemoryRouter>
          <InboxContent projectId="p01" />
        </MemoryRouter>,
      );
      expect(screen.queryByRole("radiogroup")).toBeNull();
    });
  });

  describe("session labels", () => {
    const labelsVersion = () => ({
      capabilities: [PROJECT_QUEUE_CAPABILITY, SESSION_LABELS_CAPABILITY],
    });
    function labeled(
      sessionId: string,
      labels?: string[],
      inboxVisibility?: string,
    ) {
      return {
        ...makeInboxItem(sessionId, "one"),
        ...(labels ? { labels } : {}),
        ...(inboxVisibility ? { inboxVisibility } : {}),
      };
    }
    function toggleLabel(name: string) {
      // Multi-select keeps the menu open between choices.
      if (!screen.queryByRole("menu"))
        fireEvent.click(screen.getByRole("button", { name: "filterByLabel" }));
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name }));
    }
    const shown = () =>
      screen
        .getAllByTestId(/^session-/)
        .map((row) => row.getAttribute("data-testid"));

    it("adds no card chrome to unlabeled default rows and caps label pills", () => {
      versionState.version = labelsVersion();
      inboxState.active = [
        labeled("plain"),
        labeled("many", ["a", "b", "c", "d", "e"]),
        labeled("quiet", undefined, "attention-only"),
      ];
      renderInbox(<InboxContent />);
      const plain = screen.getByTestId("session-plain");
      expect(plain.querySelector("[data-inbox-session-labels]")).toBeNull();
      const pills = screen
        .getByTestId("session-many")
        .querySelector("[data-inbox-session-labels]");
      expect(pills?.textContent).toBe("abc+2");
      expect(
        screen
          .getByTestId("session-quiet")
          .querySelector("[data-inbox-session-labels]")?.textContent,
      ).toBe("inboxVisibilityAttentionOnly");
    });

    it("filters by several labels plus Unlabeled and remembers each source", () => {
      versionState.version = labelsVersion();
      inboxState.needsAttention = [
        labeled("plain"),
        labeled("impl", ["implementor"]),
      ];
      inboxState.unread8h = [
        labeled("rev", ["reviewer"]),
        labeled("both", ["implementor", "reviewer"]),
      ];
      const view = renderInbox(<InboxContent />);
      toggleLabel("inboxLabelsUnlabeled");
      toggleLabel("implementor");
      expect(shown()).toEqual([
        "session-plain",
        "session-impl",
        "session-both",
      ]);
      expect(localStorage.getItem("yep-anywhere-inbox-labels:local")).toBe(
        JSON.stringify(["__unlabeled__", "implementor"]),
      );

      // A selected label stays offered after its rows leave the Inbox.
      inboxState.needsAttention = [labeled("plain")];
      inboxState.unread8h = [labeled("rev", ["reviewer"])];
      view.rerender(
        <MemoryRouter>
          <InboxContent />
        </MemoryRouter>,
      );
      expect(
        screen.getByRole("menuitemcheckbox", { name: "implementor" }),
      ).toBeTruthy();
      toggleLabel("inboxLabelsUnlabeled");
      expect(screen.queryAllByTestId(/^session-/)).toEqual([]);
      expect(screen.getByText("inboxFilteredEmptyTitle")).toBeTruthy();
      expect(
        screen.getByText("inboxFilteredEmptyDescriptionLabels"),
      ).toBeTruthy();

      act(() =>
        setCurrentClientSummarySourceKey(
          createClientSummaryHostSourceKey("second"),
        ),
      );
      expect(shown()).toEqual(["session-plain", "session-rev"]);
      act(() =>
        setCurrentClientSummarySourceKey(LOCAL_CLIENT_SUMMARY_SOURCE_KEY),
      );
      toggleLabel("inboxAllLabels");
      expect(shown()).toEqual(["session-plain", "session-rev"]);
    });

    it("hides the label filter until a label exists and toggles Show hidden per source", () => {
      versionState.version = labelsVersion();
      inboxState.active = [labeled("plain")];
      const view = renderInbox(<InboxContent />);
      expect(
        screen.queryByRole("button", { name: "filterByLabel" }),
      ).toBeNull();
      const showHidden = screen.getByRole("button", {
        name: "inboxShowHidden",
      });
      expect(showHidden.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(showHidden);
      expect(
        localStorage.getItem("yep-anywhere-inbox-include-hidden:local"),
      ).toBe("true");
      // The provider owns the effective state and the request it implies.
      inboxState.includeHidden = true;
      view.rerender(
        <MemoryRouter>
          <InboxContent />
        </MemoryRouter>,
      );
      expect(
        screen
          .getByRole("button", { name: "inboxShowHidden" })
          .getAttribute("aria-pressed"),
      ).toBe("true");
    });

    const editLabelsToReviewer = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Edit labels impl" }));
      fireEvent.change(screen.getByLabelText("sessionLabelsField"), {
        target: { value: "Reviewer" },
      });
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "sessionLabelsSave" }),
        );
      });
    };

    it("saves only the changed labels for a row, then refetches", async () => {
      versionState.version = labelsVersion();
      inboxState.active = [labeled("impl", ["implementor"], "active-only")];
      const runtime = fakeRuntime(LOCAL_CLIENT_SUMMARY_SOURCE_KEY);
      runtimeState.current = runtime;
      renderInbox(<InboxContent />);
      await editLabelsToReviewer();
      expect(runtime.transport.fetch).toHaveBeenCalledWith(
        "/sessions/impl/metadata",
        {
          method: "PUT",
          body: JSON.stringify({ labels: ["implementor", "reviewer"] }),
        },
      );
      await act(async () => runtime.settle());
      expect(
        runtime.summary.reportSessionCollectionMetadataChanged,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "impl",
          labels: ["implementor", "reviewer"],
        }),
      );
      // Visibility was untouched, so its echo does not carry it either.
      expect(
        runtime.summary.reportSessionCollectionMetadataChanged.mock
          .calls[0]?.[0],
      ).not.toHaveProperty("inboxVisibility");
      expect(mockRefresh).toHaveBeenCalled();
      expect(mockUpdateSessionMetadata).not.toHaveBeenCalled();
    });

    it("keeps a save on the host it started on when the source switches before it settles", async () => {
      versionState.version = labelsVersion();
      inboxState.active = [labeled("impl", ["implementor"])];
      const first = fakeRuntime(LOCAL_CLIENT_SUMMARY_SOURCE_KEY);
      const second = fakeRuntime(createClientSummaryHostSourceKey("other"));
      runtimeState.current = first;
      const view = renderInbox(<InboxContent />);
      await editLabelsToReviewer();
      expect(first.transport.fetch).toHaveBeenCalledTimes(1);

      runtimeState.current = second;
      view.rerender(
        <MemoryRouter>
          <InboxContent />
        </MemoryRouter>,
      );
      await act(async () => first.settle());

      expect(
        first.summary.reportSessionCollectionMetadataChanged,
      ).toHaveBeenCalledTimes(1);
      expect(second.transport.fetch).not.toHaveBeenCalled();
      expect(
        second.summary.reportSessionCollectionMetadataChanged,
      ).not.toHaveBeenCalled();
      // The now-current source's Inbox is not refetched for another host's write.
      expect(mockRefresh).not.toHaveBeenCalled();
    });

    it("shows no label controls or editor and ignores saved label filters without the capability", () => {
      localStorage.setItem(
        "yep-anywhere-inbox-labels:local",
        JSON.stringify(["reviewer"]),
      );
      invalidateLocalStorageValues();
      inboxState.active = [labeled("plain"), labeled("impl", ["implementor"])];
      renderInbox(<InboxContent />);
      expect(shown()).toEqual(["session-plain", "session-impl"]);
      expect(
        screen.queryByRole("button", { name: "filterByLabel" }),
      ).toBeNull();
      expect(
        screen.queryByRole("button", { name: "inboxShowHidden" }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: /^Edit labels/ })).toBeNull();
      expect(localStorage.getItem("yep-anywhere-inbox-labels:local")).toBe(
        JSON.stringify(["reviewer"]),
      );
    });
  });
});
