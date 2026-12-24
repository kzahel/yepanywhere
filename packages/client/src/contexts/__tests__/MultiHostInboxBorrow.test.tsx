// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  type InitialEntry,
  type NavigateFunction,
} from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MultiHostWorkspaceUiHost } from "../../components/ActiveHostsDialog";
import { openRelayClientSocket } from "../../lib/connection/RelayClientSocket";
import {
  ScriptedResumeSocket,
  resumeSession,
} from "../../lib/connection/__tests__/ScriptedResumeSocket";
import { upsertRelayHost, type SavedHost } from "../../lib/hostStorage";
import { MultiHostWorkspaceController } from "../../lib/multiHostWorkspace";
import {
  setMultiHostWorkspaceEnabled,
  setMultiHostWorkspaceHostIds,
} from "../../lib/multiHostWorkspacePreference";
import { resetMultiHostWorkspaceUiForTests } from "../../lib/multiHostWorkspaceUi";
import { relayRouteHostState } from "../../lib/relayRouteHost";
import { resolveSourceKeyForSavedHost } from "../../lib/sourceIdentity";
import {
  getSourceRuntimeRegistry,
  resetSourceRuntimeRegistryForTests,
} from "../../lib/sourceRuntime";
import { LAST_HOST_KEY } from "../../lib/storageKeys";
import { MultiHostInboxGate } from "../../pages/MultiHostInboxGate";
import { RelayConnectionGate } from "../../pages/RelayConnectionGate";
import { ClientSummarySourceBinding } from "../ClientSummarySourceBinding";
import { MultiHostWorkspaceProvider } from "../MultiHostWorkspaceContext";
import {
  RemoteConnectionProvider,
  useRemoteConnection,
} from "../RemoteConnectionContext";

// Only the socket hop is scripted; SRP resume, transports, the pool, the
// provider, the source binding and both route gates are production code.
vi.mock("../../lib/connection/RelayClientSocket", () => ({
  openRelayClientSocket: vi.fn(async () => {
    throw new Error("route must borrow, not dial");
  }),
}));
vi.mock("../../RemoteApp", () => ({
  ConnectedAppContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let sockets: Map<string, ScriptedResumeSocket[]>;
let controller: MultiHostWorkspaceController;
let navigate: NavigateFunction;
let remote: ReturnType<typeof useRemoteConnection>;
let currentSearch = "";

async function flush() {
  await act(async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  });
}

function saveHost(
  relayUsername: string,
  relayUrl = "wss://relay-a/ws",
  { srpUsername = resumeSession.username, session = true } = {},
) {
  return upsertRelayHost({
    relayUrl,
    relayUsername,
    srpUsername,
    session: session ? { ...resumeSession } : undefined,
  });
}

function Page() {
  return <output>attached</output>;
}

function Probe() {
  navigate = useNavigate();
  remote = useRemoteConnection();
  currentSearch = useLocation().search;
  return null;
}

function currentSourceKey() {
  return getSourceRuntimeRegistry().getCurrentSourceRuntime().sourceKey;
}

function liveSockets(host: SavedHost) {
  return (sockets.get(host.id) ?? []).filter(
    (socket) => socket.readyState === 1,
  );
}

function warm(host: SavedHost) {
  return controller.getWarmConnection(host.id)?.connection;
}

function App({ initialEntry = "/-/inbox" }: { initialEntry?: InitialEntry }) {
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <MultiHostWorkspaceProvider controller={controller}>
        <RemoteConnectionProvider>
          <ClientSummarySourceBinding />
          <Probe />
          <Routes>
            <Route
              path="/-/inbox"
              element={<MultiHostInboxGate standalone={<p>standalone</p>} />}
            >
              <Route index element={<Page />} />
            </Route>
            <Route
              path="/-/relay/:relayUsername"
              element={<RelayConnectionGate />}
            >
              <Route path="inbox" element={<Page />} />
            </Route>
            <Route path="/login/relay" element={<p>login</p>} />
          </Routes>
          <MultiHostWorkspaceUiHost />
        </RemoteConnectionProvider>
      </MultiHostWorkspaceProvider>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  // Node's TextEncoder returns another realm's Uint8Array under jsdom.
  const Encoder = TextEncoder;
  vi.stubGlobal(
    "TextEncoder",
    class extends Encoder {
      override encode(text?: string) {
        return Uint8Array.from(super.encode(text));
      }
    },
  );
  localStorage.clear();
  sessionStorage.clear();
  resetMultiHostWorkspaceUiForTests();
  vi.mocked(openRelayClientSocket).mockClear();
  sockets = new Map();
  controller = new MultiHostWorkspaceController({
    createSocketPool: () => ({
      setHosts: () => {},
      dispose: () => {},
      createSocketFactory: (host) => async () => {
        const socket = new ScriptedResumeSocket();
        sockets.set(host.id, [...(sockets.get(host.id) ?? []), socket]);
        return socket;
      },
    }),
  });
  setMultiHostWorkspaceEnabled(true);
});

afterEach(() => {
  cleanup();
  setMultiHostWorkspaceEnabled(false);
  setMultiHostWorkspaceHostIds(null);
  resetSourceRuntimeRegistryForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("merged Inbox borrowing", () => {
  it("never resumes the last saved host when no host is checked", async () => {
    const alpha = saveHost("alpha");
    localStorage.setItem(LAST_HOST_KEY, alpha.id);
    setMultiHostWorkspaceHostIds([]);
    render(<App />);
    await flush();

    expect(screen.getByText("standalone")).toBeTruthy();
    expect(remote.isAutoResuming).toBe(false);
    expect(remote.connection).toBeNull();
    expect(openRelayClientSocket).not.toHaveBeenCalled();
    expect(sockets.size).toBe(0);
  });

  it("binds the shell to the borrowed host and fails over when it is unchecked", async () => {
    const alpha = saveHost("alpha");
    const beta = saveHost("beta");
    localStorage.setItem(LAST_HOST_KEY, alpha.id);
    render(<App />);
    await flush();

    expect(screen.getByText("attached")).toBeTruthy();
    expect(openRelayClientSocket).not.toHaveBeenCalled();
    expect(remote.connection).toBe(warm(alpha));
    expect(currentSourceKey()).toBe(resolveSourceKeyForSavedHost(alpha));

    act(() => controller.setHostEnabled(alpha.id, false));
    await flush();

    expect(screen.getByText("attached")).toBeTruthy();
    expect(remote.currentHostId).toBe(beta.id);
    expect(remote.connection).toBe(warm(beta));
    expect(currentSourceKey()).toBe(resolveSourceKeyForSavedHost(beta));
    // The released, unchecked host's retired socket is closed.
    expect(liveSockets(alpha)).toHaveLength(0);

    act(() => controller.setHostEnabled(beta.id, false));
    await flush();

    expect(screen.getByText("standalone")).toBeTruthy();
    expect(remote.connection).toBeNull();
    expect(liveSockets(beta)).toHaveLength(0);
    expect(currentSourceKey()).not.toBe(resolveSourceKeyForSavedHost(beta));
    expect(openRelayClientSocket).not.toHaveBeenCalled();
  });

  it("releases the borrow when leaving for a route that does not reuse it", async () => {
    const alpha = saveHost("alpha");
    saveHost("beta");
    render(<App />);
    await flush();
    expect(remote.connection).toBe(warm(alpha));

    act(() => navigate("/login/relay?u=beta"));
    await flush();

    expect(screen.getByText("login")).toBeTruthy();
    expect(remote.connection).toBeNull();
    expect(controller.getSnapshot().hosts[0]).toMatchObject({
      hostId: alpha.id,
      status: "connected",
      borrowed: false,
    });
    expect(liveSockets(alpha)).toHaveLength(1);
  });

  it("routes colliding relay usernames to the saved host the user picked", async () => {
    const first = saveHost("alpha", "wss://relay-a/ws");
    const second = saveHost("alpha", "wss://relay-b/ws");
    expect(second.id).not.toBe(first.id);
    render(<App />);
    await flush();
    expect(remote.connection).toBe(warm(first));

    act(() =>
      navigate("/-/relay/alpha/inbox", {
        state: relayRouteHostState(second.id),
      }),
    );
    await flush();

    expect(screen.getByText("attached")).toBeTruthy();
    expect(remote.currentHostId).toBe(second.id);
    expect(remote.connection).toBe(warm(second));
    expect(currentSourceKey()).toBe(resolveSourceKeyForSavedHost(second));

    // Same-username navigation without state stays on the picked host.
    act(() => navigate("/-/relay/alpha/inbox?tab=1"));
    await flush();
    expect(remote.connection).toBe(warm(second));

    act(() =>
      navigate("/-/relay/alpha/inbox", {
        state: relayRouteHostState(first.id),
      }),
    );
    await flush();
    expect(remote.currentHostId).toBe(first.id);
    expect(remote.connection).toBe(warm(first));
    expect(openRelayClientSocket).not.toHaveBeenCalled();
  });

  it("cold-resumes the saved host the route state selected, not the first with its relay username", async () => {
    const unreachable = saveHost("alpha", "wss://relay-a/ws");
    const selected = saveHost("alpha", "wss://relay-b/ws");
    // Only the selected host is pooled; resuming the other would dial.
    setMultiHostWorkspaceHostIds([selected.id]);
    render(
      <App
        initialEntry={{
          pathname: "/-/relay/alpha/inbox",
          state: relayRouteHostState(selected.id),
        }}
      />,
    );
    await flush();

    expect(screen.getByText("attached")).toBeTruthy();
    expect(remote.currentHostId).toBe(selected.id);
    expect(remote.connection).toBe(warm(selected));
    expect(remote.autoResumeError).toBeNull();
    expect(openRelayClientSocket).not.toHaveBeenCalled();
    expect(unreachable.id).not.toBe(selected.id);
  });

  it("cold-loads the saved host a new tab's ?host= names when it has no route state", async () => {
    const unreachable = saveHost("alpha", "wss://relay-a/ws");
    const selected = saveHost("alpha", "wss://relay-b/ws");
    setMultiHostWorkspaceHostIds([selected.id]);
    render(
      <App
        initialEntry={{
          pathname: "/-/relay/alpha/inbox",
          search: `?host=${encodeURIComponent(selected.id)}`,
        }}
      />,
    );
    await flush();

    expect(screen.getByText("attached")).toBeTruthy();
    expect(remote.currentHostId).toBe(selected.id);
    expect(remote.connection).toBe(warm(selected));
    expect(openRelayClientSocket).not.toHaveBeenCalled();

    expect(unreachable.id).not.toBe(selected.id);
  });

  it("sends a selected signed-out host to its own relay and account", async () => {
    saveHost("alpha", "wss://relay-a/ws");
    const expired = saveHost("alpha", "wss://relay-b/ws", {
      srpUsername: "limited-user",
      session: false,
    });
    render(<App />);
    await flush();

    act(() =>
      navigate("/-/relay/alpha/inbox", {
        state: relayRouteHostState(expired.id),
      }),
    );
    await flush();

    expect(screen.getByText("login")).toBeTruthy();
    const params = new URLSearchParams(currentSearch);
    expect(params.get("u")).toBe("alpha");
    expect(params.get("r")).toBe("wss://relay-b/ws");
    expect(params.get("as")).toBe("limited-user");
  });
});
