// @vitest-environment jsdom

/**
 * Plan 203 Slice 3: New Session's Host selector. The composer below stands
 * in for NewSessionForm but keeps its real draft contract: the per-host
 * draft (`useDraftPersistence`) and the per-host prefill it takes on mount.
 * The route stand-in remounts the page per saved host, as RelayConnectionGate
 * does, including for saved hosts that share a relay username.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Fragment, type ReactNode, useRef } from "react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chooseWorkspaceHost,
  WorkspaceHosts,
  workspaceHost,
} from "../../components/__tests__/hostScopeWorkspaceHarness";
import { createNewSessionDraftKey } from "../../hooks/useDrafts";
import type { ClientSummarySourceKey } from "../../lib/clientSummarySourceKey";
import {
  draftStorageValueForText,
  readDraftTextValue,
} from "../../lib/draftEnvelope";
import { draftStorage } from "../../lib/draftSyncStorage";
import type { MultiHostWorkspaceHostState } from "../../lib/multiHostWorkspace";
import { setMultiHostWorkspaceEnabled } from "../../lib/multiHostWorkspacePreference";
import { NewSessionPage } from "../NewSessionPage";

const route = vi.hoisted(() => ({ hostId: "" }));

/** Projects at one absolute path on both machines share their encoded id. */
const catalog = vi.hoisted(() => ({ sharedPath: false }));

const remote = vi.hoisted(() => ({
  value: null as { currentHostId: string; connection: object } | null,
}));

vi.mock("../../contexts/RemoteConnectionContext", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../contexts/RemoteConnectionContext")
  >()),
  useOptionalRemoteConnection: () => remote.value,
}));

vi.mock("../../lib/clientSummarySourceKey", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../lib/clientSummarySourceKey")
  >()),
  useClientSummarySourceKey: () => `host:${route.hostId}`,
}));

vi.mock("../../components/NewSessionForm", async () => {
  const { useEffect } = await import("react");
  const { useDraftPersistence } = await import(
    "../../hooks/useDraftPersistence"
  );
  const { createNewSessionDraftKey } = await import("../../hooks/useDrafts");
  const { consumeNewSessionPrefill } = await import(
    "../../lib/newSessionPrefill"
  );
  const { useClientSummarySourceKey } = await import(
    "../../lib/clientSummarySourceKey"
  );
  return {
    NewSessionForm: ({
      projectId,
      projects,
      preferredProvider,
      preferredModel,
    }: {
      projectId?: string;
      projects: readonly { id: string }[];
      preferredProvider?: string;
      preferredModel?: string;
    }) => {
      const sourceKey = useClientSummarySourceKey();
      const [message, setMessage] = useDraftPersistence(
        createNewSessionDraftKey(sourceKey),
      );
      // NewSessionForm takes the host's prefill on mount the same way.
      useEffect(() => {
        const record = consumeNewSessionPrefill(sourceKey);
        if (record) setMessage(record.text);
      }, [sourceKey, setMessage]);
      return (
        <div data-new-session-form>
          <textarea
            data-testid="prompt"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
          />
          <div data-new-session-project-chooser data-testid="form-project">
            {projectId ?? "none"}
          </div>
          <div data-testid="form-projects">
            {projects.map((project) => project.id).join(",")}
          </div>
          <div data-testid="form-provider">
            {`${preferredProvider ?? "none"}/${preferredModel ?? "none"}`}
          </div>
        </div>
      );
    },
  };
});

vi.mock("../../components/PageHeader", () => ({
  PageHeader: ({ title, actions }: { title: string; actions?: ReactNode }) => (
    <div>
      {title}
      {actions}
    </div>
  ),
}));

vi.mock("../../contexts/ToastContext", () => ({
  useToastContext: () => ({ showToast: vi.fn() }),
}));

vi.mock("../../hooks/useDocumentTitle", () => ({
  useDocumentTitle: vi.fn(),
}));

vi.mock("../../hooks/useVersion", () => ({
  useVersion: () => ({ version: { capabilities: [] } }),
}));

vi.mock("../../hooks/useActingPrincipal", () => ({
  useActingPrincipal: () => ({
    principal: { username: null },
    resolved: true,
  }),
}));

function projectFor(hostId: string) {
  return {
    id: `${hostId}-project`,
    name: `${hostId} project`,
    path: `/tmp/${hostId}`,
    sessionCount: 1,
    activeOwnedCount: 0,
    activeExternalCount: 0,
    lastActivity: "2026-12-06T10:00:00.000Z",
  };
}

function projectsFor(hostId: string) {
  return catalog.sharedPath
    ? [projectFor(hostId), { ...projectFor("same-path"), id: "same-path" }]
    : [projectFor(hostId)];
}

// Each host serves only its own projects.
vi.mock("../../hooks/useProjects", () => ({
  useProjects: () => ({
    projects: projectsFor(route.hostId),
    loading: false,
    complete: true,
    error: null,
  }),
  useProject: (projectId: string | undefined) => {
    const project =
      projectsFor(route.hostId).find(
        (candidate) => candidate.id === projectId,
      ) ?? null;
    return {
      project,
      loading: false,
      error: projectId && !project ? new Error("not found") : null,
    };
  },
}));

vi.mock("../../hooks/useRecentSessions", () => ({
  useRecentSessions: () => ({
    recentSessions: [],
    recentProjectIds: [],
    isLoadingVisits: false,
    isLoading: false,
    error: null,
    recordVisit: vi.fn(),
    clearRecents: vi.fn(),
    refetch: vi.fn(),
  }),
}));

vi.mock("../../i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("../../layouts", () => ({
  MainContent: ({ children }: { children: ReactNode }) => (
    <main>{children}</main>
  ),
  useNavigationLayout: () => ({
    openSidebar: vi.fn(),
    isWideScreen: true,
    toggleSidebar: vi.fn(),
    isSidebarCollapsed: false,
  }),
}));

/**
 * The relay gate's host choice: route state names the saved host and sticks
 * for later same-username navigation without state; a different host
 * remounts the page under that host's connection.
 */
function RelayGateStandIn() {
  const { relayUsername } = useParams();
  const location = useLocation();
  const selected = useRef<{ username?: string; hostId: string } | null>(null);
  const stateHostId = (location.state as { hostId?: string } | null)?.hostId;
  const hostId =
    stateHostId ??
    (selected.current?.username === relayUsername
      ? selected.current?.hostId
      : undefined) ??
    `host-${relayUsername}`;
  selected.current = { username: relayUsername, hostId };
  route.hostId = hostId;
  remote.value = { currentHostId: hostId, connection: {} };
  return (
    <Fragment key={hostId}>
      <NewSessionPage />
    </Fragment>
  );
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}`}</output>
  );
}

function HistoryControls() {
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => navigate(-1)}>
        Back
      </button>
      <button type="button" onClick={() => navigate(1)}>
        Forward
      </button>
    </>
  );
}

type Entry = { pathname: string; search?: string; state?: object };

function renderNewSession(
  hosts: MultiHostWorkspaceHostState[],
  entry: Entry | Entry[],
  initialIndex?: number,
) {
  return render(
    <WorkspaceHosts hosts={hosts}>
      <MemoryRouter
        initialEntries={Array.isArray(entry) ? entry : [entry]}
        initialIndex={initialIndex}
      >
        <HistoryControls />
        <Routes>
          <Route
            path="/-/relay/:relayUsername/new-session"
            element={<RelayGateStandIn />}
          />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </WorkspaceHosts>,
  );
}

function prompt(): HTMLTextAreaElement {
  return screen.getByTestId("prompt") as HTMLTextAreaElement;
}

/** One change event per character, each typed onto what the field shows. */
function typeSequentially(text: string) {
  const field = prompt();
  field.focus();
  for (const character of text) {
    const next = `${field.value}${character}`;
    fireEvent.change(field, { target: { value: next } });
    expect(prompt()).toBe(field);
    expect(field.value).toBe(next);
    expect(document.activeElement).toBe(field);
  }
}

function hostField(): Element | null {
  return document.querySelector("[data-new-session-host-field]");
}

function savedDraft(sourceKey: string): string {
  return readDraftTextValue(
    draftStorage.getItem(
      createNewSessionDraftKey(sourceKey as ClientSummarySourceKey),
    ),
  );
}

const alpha = workspaceHost("alpha");
const beta = workspaceHost("beta");

function currentHost(): string | null | undefined {
  return document
    .querySelector("[data-host-scope-trigger]")
    ?.getAttribute("data-host-scope-trigger");
}

function setDraft(sourceKey: string, text: string) {
  draftStorage.setItem(
    createNewSessionDraftKey(sourceKey as ClientSummarySourceKey),
    draftStorageValueForText(text) ?? "",
  );
}

beforeEach(() => {
  catalog.sharedPath = false;
  localStorage.clear();
  sessionStorage.clear();
  setMultiHostWorkspaceEnabled(true);
});

afterEach(() => {
  cleanup();
  remote.value = null;
  setMultiHostWorkspaceEnabled(false);
});

describe("NewSessionPage host selector", () => {
  it("puts Host before Project only while the workspace is on", () => {
    renderNewSession([alpha, beta], {
      pathname: "/-/relay/alpha/new-session",
      state: { hostId: alpha.hostId },
    });
    const field = hostField();
    const project = document.querySelector(
      "[data-new-session-project-chooser]",
    );
    if (!field || !project) throw new Error("Host or Project row missing");
    expect(
      field.compareDocumentPosition(project) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    cleanup();
    setMultiHostWorkspaceEnabled(false);
    renderNewSession([alpha, beta], { pathname: "/-/relay/alpha/new-session" });
    expect(hostField()).toBeNull();
    expect(
      document.querySelector("[data-new-session-project-chooser]"),
    ).not.toBeNull();
  });

  it("shows the host New Session was opened for from a host-filtered Inbox", () => {
    renderNewSession([alpha, beta], {
      pathname: "/-/relay/beta/new-session",
      state: { hostId: beta.hostId },
    });
    expect(
      document
        .querySelector("[data-host-scope-trigger]")
        ?.getAttribute("data-host-scope-trigger"),
    ).toBe(beta.hostId);
    expect(screen.getByTestId("form-projects").textContent).toBe(
      "host-beta-project",
    );
  });

  it("carries unsent text to the chosen host with that host's projects", () => {
    renderNewSession([alpha, beta], {
      pathname: "/-/relay/alpha/new-session",
      state: { hostId: alpha.hostId },
    });
    // Arrive with this host's project, provider and model chosen.
    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/alpha/new-session?projectId=host-alpha-project",
    );
    typeSequentially("Fix the flaky relay test");
    const alphaField = prompt();

    chooseWorkspaceHost(fireEvent.click, beta.hostId);

    expect(prompt()).not.toBe(alphaField);
    expect(prompt().value).toBe("Fix the flaky relay test");
    expect(screen.getByTestId("form-projects").textContent).toBe(
      "host-beta-project",
    );
    expect(screen.getByTestId("form-project").textContent).toBe(
      "host-beta-project",
    );
    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/beta/new-session?projectId=host-beta-project",
    );
    expect(
      document
        .querySelector("[data-host-scope-trigger]")
        ?.getAttribute("data-host-scope-trigger"),
    ).toBe(beta.hostId);

    // The carried text is the new host's draft, and typing continues there.
    typeSequentially(" now");
    expect(savedDraft(beta.sourceKey)).toBe("Fix the flaky relay test now");
    expect(sessionStorage.length).toBe(0);
  });

  it("drops this host's provider and model choice on the other host", () => {
    renderNewSession([alpha, beta], {
      pathname: "/-/relay/alpha/new-session",
      search: "?projectId=host-alpha-project&provider=codex&model=o5",
      state: { hostId: alpha.hostId },
    });
    expect(screen.getByTestId("form-provider").textContent).toBe("codex/o5");
    typeSequentially("Draft");

    chooseWorkspaceHost(fireEvent.click, beta.hostId);

    expect(screen.getByTestId("form-provider").textContent).toBe("none/none");
    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/beta/new-session?projectId=host-beta-project",
    );
    expect(prompt().value).toBe("Draft");
  });

  it("carries text between saved hosts that share a relay username", () => {
    const one = workspaceHost("one", { relayUsername: "shared" });
    const two = workspaceHost("two", {
      relayUsername: "shared",
      relayUrl: "wss://relay-two.test/ws",
    });
    renderNewSession([one, two], {
      pathname: "/-/relay/shared/new-session",
      state: { hostId: one.hostId },
    });
    typeSequentially("Same name, other host");

    chooseWorkspaceHost(fireEvent.click, two.hostId);

    expect(prompt().value).toBe("Same name, other host");
    expect(screen.getByTestId("form-projects").textContent).toBe(
      "host-two-project",
    );
    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/shared/new-session?projectId=host-two-project",
    );
    expect(
      document
        .querySelector("[data-host-scope-trigger]")
        ?.getAttribute("data-host-scope-trigger"),
    ).toBe(two.hostId);
  });

  it("keeps the chosen host's own unsent draft", () => {
    draftStorage.setItem(
      createNewSessionDraftKey(beta.sourceKey),
      draftStorageValueForText("Beta notes") ?? "",
    );
    renderNewSession([alpha, beta], {
      pathname: "/-/relay/alpha/new-session",
      state: { hostId: alpha.hostId },
    });
    typeSequentially("Alpha idea");

    chooseWorkspaceHost(fireEvent.click, beta.hostId);

    expect(prompt().value).toBe("Beta notes\n\nAlpha idea");
  });

  it("leaves the chosen host's draft alone when there is nothing to carry", () => {
    draftStorage.setItem(
      createNewSessionDraftKey(beta.sourceKey),
      draftStorageValueForText("Beta notes") ?? "",
    );
    renderNewSession([alpha, beta], {
      pathname: "/-/relay/alpha/new-session",
      state: { hostId: alpha.hostId },
    });

    chooseWorkspaceHost(fireEvent.click, beta.hostId);

    expect(prompt().value).toBe("Beta notes");
    expect(sessionStorage.length).toBe(0);
  });

  it("moves the text, so A → B (edit) → A brings back only the edited prompt", () => {
    renderNewSession([alpha, beta], {
      pathname: "/-/relay/alpha/new-session",
      state: { hostId: alpha.hostId },
    });
    typeSequentially("Deploy staging");

    chooseWorkspaceHost(fireEvent.click, beta.hostId);
    expect(prompt().value).toBe("Deploy staging");
    expect(savedDraft(alpha.sourceKey)).toBe("");

    fireEvent.change(prompt(), { target: { value: "Deploy " } });
    typeSequentially("production");
    chooseWorkspaceHost(fireEvent.click, alpha.hostId);

    expect(currentHost()).toBe(alpha.hostId);
    expect(prompt().value).toBe("Deploy production");
    expect(savedDraft(beta.sourceKey)).toBe("");
    expect(sessionStorage.length).toBe(0);
  });

  it("keeps the text on its origin when the chosen host cannot save it", () => {
    const betaKey = createNewSessionDraftKey(beta.sourceKey);
    const setItem = draftStorage.setItem.bind(draftStorage);
    const write = vi
      .spyOn(draftStorage, "setItem")
      .mockImplementation((key, value) => {
        if (key === betaKey) throw new Error("QuotaExceededError");
        setItem(key, value);
      });
    try {
      renderNewSession([alpha, beta], {
        pathname: "/-/relay/alpha/new-session",
        state: { hostId: alpha.hostId },
      });
      typeSequentially("Only copy of this prompt");

      chooseWorkspaceHost(fireEvent.click, beta.hostId);

      expect(currentHost()).toBe(beta.hostId);
      expect(prompt().value).toBe("");
      expect(savedDraft(alpha.sourceKey)).toBe("Only copy of this prompt");
    } finally {
      write.mockRestore();
    }
  });

  it("never replays a handoff when Back and Forward revisit its entry", () => {
    renderNewSession([alpha, beta], {
      pathname: "/-/relay/alpha/new-session",
      state: { hostId: alpha.hostId },
    });
    typeSequentially("Ship it");
    chooseWorkspaceHost(fireEvent.click, beta.hostId);
    typeSequentially(" today");

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(currentHost()).toBe(alpha.hostId);
    expect(prompt().value).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(currentHost()).toBe(beta.hostId);
    expect(prompt().value).toBe("Ship it today");
  });

  it("applies no handoff whose origin changed after an abandoned switch", () => {
    // The user picked beta, the switch never arrived, and alpha's draft
    // was edited since; beta has newer text of its own.
    setDraft(alpha.sourceKey, "Edited on alpha since");
    setDraft(beta.sourceKey, "Newer beta text");
    renderNewSession(
      [alpha, beta],
      [
        {
          pathname: "/-/relay/alpha/new-session",
          state: { hostId: alpha.hostId },
        },
        {
          pathname: "/-/relay/beta/new-session",
          state: {
            hostId: beta.hostId,
            yaNewSessionDraftHandoff: {
              id: "abandoned",
              from: alpha.sourceKey,
              text: "Old alpha text",
            },
          },
        },
      ],
      0,
    );
    expect(prompt().value).toBe("Edited on alpha since");
    expect(sessionStorage.length).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Forward" }));

    expect(currentHost()).toBe(beta.hostId);
    expect(prompt().value).toBe("Newer beta text");
    expect(savedDraft(alpha.sourceKey)).toBe("Edited on alpha since");
  });

  it("returns Back to the exact saved host when relay usernames collide", () => {
    const one = workspaceHost("one", { relayUsername: "shared" });
    const two = workspaceHost("two", {
      relayUsername: "shared",
      relayUrl: "wss://relay-two.test/ws",
    });
    renderNewSession([one, two], {
      pathname: "/-/relay/shared/new-session",
      state: { hostId: one.hostId },
    });
    // The project choice replaced this entry; it still names host one.
    expect(screen.getByTestId("location").textContent).toBe(
      "/-/relay/shared/new-session?projectId=host-one-project",
    );
    chooseWorkspaceHost(fireEvent.click, two.hostId);
    expect(currentHost()).toBe(two.hostId);

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(currentHost()).toBe(one.hostId);
    expect(screen.getByTestId("form-projects").textContent).toBe(
      "host-one-project",
    );

    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(currentHost()).toBe(two.hostId);
  });

  it("keeps each host's recent project its own when project ids collide", () => {
    catalog.sharedPath = true;
    renderNewSession([alpha, beta], {
      pathname: "/-/relay/alpha/new-session",
      search: "?projectId=same-path",
      state: { hostId: alpha.hostId },
    });
    expect(screen.getByTestId("form-project").textContent).toBe("same-path");

    chooseWorkspaceHost(fireEvent.click, beta.hostId);

    expect(screen.getByTestId("form-project").textContent).toBe(
      "host-beta-project",
    );
  });

  it("keeps the Host selector on New Session's error screen", () => {
    renderNewSession([alpha, beta], {
      pathname: "/-/relay/alpha/new-session",
      search: "?projectId=gone",
      state: { hostId: alpha.hostId },
    });
    expect(screen.queryByTestId("prompt")).toBeNull();
    expect(hostField()).not.toBeNull();

    chooseWorkspaceHost(fireEvent.click, beta.hostId);
    expect(screen.getByTestId("form-project").textContent).toBe(
      "host-beta-project",
    );
  });
});
