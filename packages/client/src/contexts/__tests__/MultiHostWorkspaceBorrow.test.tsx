// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  MemoryRouter,
  Route,
  Routes,
  useNavigate,
  type NavigateFunction,
} from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayConnectionGate } from "../../pages/RelayConnectionGate";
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
import { resolveSourceKeyForSavedHost } from "../../lib/sourceIdentity";
import {
  getSourceRuntimeRegistry,
  resetSourceRuntimeRegistryForTests,
} from "../../lib/sourceRuntime";
import { ClientSummarySourceBinding } from "../ClientSummarySourceBinding";
import { MultiHostWorkspaceProvider } from "../MultiHostWorkspaceContext";
import {
  RemoteConnectionProvider,
  useRemoteConnection,
} from "../RemoteConnectionContext";

// Only the socket hop is scripted; SRP resume, encryption, transports, the
// pool controller, the provider and the route gate are production code.
vi.mock("../../lib/connection/RelayClientSocket", () => ({
  openRelayClientSocket: vi.fn(async () => {
    throw new Error("route must borrow, not dial");
  }),
}));
vi.mock("../../RemoteApp", () => ({
  ConnectedAppContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const relayUrl = "wss://test-relay/ws";
let alpha: SavedHost;
let beta: SavedHost;
let sockets: Map<string, ScriptedResumeSocket[]>;
// A relay username listed here answers only once its gate opens.
let slowHosts: Map<string, Promise<void>>;
let controller: MultiHostWorkspaceController;
let navigate: NavigateFunction;
let remote: ReturnType<typeof useRemoteConnection>;

async function flush() {
  await act(async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  });
}

function Page() {
  remote = useRemoteConnection();
  return <output>{remote.connection ? "attached" : "detached"}</output>;
}

function Probe() {
  navigate = useNavigate();
  remote = useRemoteConnection();
  return null;
}

function currentSourceKey() {
  return getSourceRuntimeRegistry().getCurrentSourceRuntime().sourceKey;
}

function App() {
  return (
    <MemoryRouter initialEntries={["/-/relay/alpha/inbox"]}>
      <MultiHostWorkspaceProvider controller={controller}>
        <RemoteConnectionProvider>
          <ClientSummarySourceBinding />
          <Probe />
          <Routes>
            <Route
              path="/-/relay/:relayUsername"
              element={<RelayConnectionGate />}
            >
              <Route path="inbox" element={<Page />} />
            </Route>
            <Route path="/login/relay" element={<div>Login route</div>} />
          </Routes>
        </RemoteConnectionProvider>
      </MultiHostWorkspaceProvider>
    </MemoryRouter>
  );
}

function liveSockets(host: SavedHost) {
  return (sockets.get(host.relayUsername!) ?? []).filter(
    (socket) => socket.readyState === 1,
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
  alpha = upsertRelayHost({
    relayUrl,
    relayUsername: "alpha",
    srpUsername: resumeSession.username,
    session: { ...resumeSession },
  });
  beta = upsertRelayHost({
    relayUrl,
    relayUsername: "beta",
    srpUsername: resumeSession.username,
    session: { ...resumeSession },
  });
  sockets = new Map();
  slowHosts = new Map();
  controller = new MultiHostWorkspaceController({
    createSocketPool: () => ({
      setHosts: () => {},
      dispose: () => {},
      createSocketFactory: (host) => async () => {
        await slowHosts.get(host.relayUsername!);
        const socket = new ScriptedResumeSocket();
        const list = sockets.get(host.relayUsername!) ?? [];
        list.push(socket);
        sockets.set(host.relayUsername!, list);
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

describe("multi-host workspace borrowing", () => {
  it("borrows pooled connections across host switches and route leave without closing them", async () => {
    render(<App />);
    await flush();

    expect(screen.getByText("attached")).toBeTruthy();
    expect(openRelayClientSocket).not.toHaveBeenCalled();
    expect(liveSockets(alpha)).toHaveLength(1);
    expect(liveSockets(beta)).toHaveLength(1);
    expect(currentSourceKey()).toBe(resolveSourceKeyForSavedHost(alpha));
    expect(remote.connection).toBe(
      controller.getWarmConnection(alpha.id)?.connection,
    );

    act(() => navigate("/-/relay/beta/inbox"));
    await flush();

    expect(screen.getByText("attached")).toBeTruthy();
    expect(remote.connection).toBe(
      controller.getWarmConnection(beta.id)?.connection,
    );
    const betaSource = resolveSourceKeyForSavedHost(beta);
    expect(currentSourceKey()).toBe(betaSource);
    // Route API calls reach the borrowed host's own socket.
    await act(async () => {
      await getSourceRuntimeRegistry()
        .getCurrentSourceRuntime()
        .transport.fetch("/api/scope-probe");
    });
    expect(liveSockets(beta)[0]?.sent).toContainEqual(
      expect.objectContaining({ type: "request", path: "/api/scope-probe" }),
    );
    expect(liveSockets(alpha)[0]?.sent).not.toContainEqual(
      expect.objectContaining({ path: "/api/scope-probe" }),
    );

    act(() => navigate("/login/relay"));
    await flush();

    expect(screen.getByText("Login route")).toBeTruthy();
    expect(openRelayClientSocket).not.toHaveBeenCalled();
    expect(liveSockets(alpha)).toHaveLength(1);
    expect(liveSockets(beta)).toHaveLength(1);
    expect(sockets.get("alpha")).toHaveLength(1);
    expect(sockets.get("beta")).toHaveLength(1);
    expect(
      controller
        .getSnapshot()
        .hosts.map((host) => [host.status, host.borrowed]),
    ).toEqual([
      ["connected", false],
      ["connected", false],
    ]);

    act(() => setMultiHostWorkspaceEnabled(false));
    expect(liveSockets(alpha)).toHaveLength(0);
    expect(liveSockets(beta)).toHaveLength(0);
  });

  it("hands an already-connected route over to the pool when the workspace is enabled", async () => {
    setMultiHostWorkspaceEnabled(false);
    const routeSocket = new ScriptedResumeSocket();
    vi.mocked(openRelayClientSocket).mockImplementationOnce(
      async () => routeSocket as unknown as WebSocket,
    );
    render(<App />);
    await flush();
    expect(screen.getByText("attached")).toBeTruthy();
    expect(sockets.size).toBe(0);
    const ownConnection = remote.connection;

    act(() => setMultiHostWorkspaceEnabled(true));
    await flush();

    const pooled = controller.getWarmConnection(alpha.id)?.connection;
    expect(pooled).toBeTruthy();
    expect(remote.connection).toBe(pooled);
    expect(remote.connection).not.toBe(ownConnection);
    expect(routeSocket.readyState).toBe(3);
    expect(controller.getSnapshot().hosts[0]?.borrowed).toBe(true);
    await act(async () => {
      await getSourceRuntimeRegistry()
        .getCurrentSourceRuntime()
        .transport.fetch("/api/after-handoff");
    });
    expect(liveSockets(alpha)[0]?.sent).toContainEqual(
      expect.objectContaining({ path: "/api/after-handoff" }),
    );

    act(() => navigate("/login/relay"));
    await flush();
    expect(liveSockets(alpha)).toHaveLength(1);
  });

  it("keeps the current page on a borrowed host that is unchecked until the route is left", async () => {
    render(<App />);
    await flush();
    expect(screen.getByText("attached")).toBeTruthy();

    act(() => controller.setHostEnabled(alpha.id, false));
    await flush();

    expect(screen.getByText("attached")).toBeTruthy();
    expect(liveSockets(alpha)).toHaveLength(1);
    expect(controller.getSnapshot().hosts.map((host) => host.hostId)).toEqual([
      beta.id,
    ]);

    act(() => navigate("/-/relay/beta/inbox"));
    await flush();

    expect(screen.getByText("attached")).toBeTruthy();
    expect(liveSockets(alpha)).toHaveLength(0);
    expect(liveSockets(beta)).toHaveLength(1);
  });

  it("lets the route leave a slow host for a healthy peer without waiting", async () => {
    let answerAlpha!: () => void;
    slowHosts.set(
      "alpha",
      new Promise<void>((resolve) => {
        answerAlpha = resolve;
      }),
    );
    render(<App />);
    await flush();
    expect(screen.queryByText("attached")).toBeNull();
    expect(remote.isAutoResuming).toBe(true);

    act(() => navigate("/-/relay/beta/inbox"));
    await flush();

    expect(screen.getByText("attached")).toBeTruthy();
    expect(remote.isAutoResuming).toBe(false);
    expect(remote.connection).toBe(
      controller.getWarmConnection(beta.id)?.connection,
    );

    // The abandoned wait settles quietly; alpha warms up in the background.
    answerAlpha();
    await flush();
    expect(controller.getSnapshot().hosts).toMatchObject([
      { hostId: alpha.id, status: "connected", borrowed: false },
      { hostId: beta.id, status: "connected", borrowed: true },
    ]);
    expect(remote.connection).toBe(
      controller.getWarmConnection(beta.id)?.connection,
    );
  });

  it("logs out of a borrowed host without the pool redialing it", async () => {
    render(<App />);
    await flush();
    expect(screen.getByText("attached")).toBeTruthy();

    act(() => remote.disconnect());
    await flush();

    expect(liveSockets(alpha)).toHaveLength(0);
    expect(sockets.get("alpha")).toHaveLength(1);
    expect(liveSockets(beta)).toHaveLength(1);
    expect(
      controller.getSnapshot().hosts.map((host) => [host.hostId, host.status]),
    ).toEqual([
      [alpha.id, "idle"],
      [beta.id, "connected"],
    ]);
  });

  it("keeps a sign-in without Remember Me instead of adopting the pooled session", async () => {
    render(<App />);
    await flush();
    const pooled = controller.getWarmConnection(alpha.id)?.connection;
    expect(remote.connection).toBe(pooled);

    const routeSocket = new ScriptedResumeSocket();
    vi.mocked(openRelayClientSocket).mockImplementationOnce(
      async () => routeSocket as unknown as WebSocket,
    );
    await act(async () => {
      await remote.connectViaRelay({
        relayUrl,
        relayUsername: "alpha",
        srpUsername: resumeSession.username,
        srpPassword: "",
        rememberMe: false,
        onStatusChange: () => {},
        session: { ...resumeSession },
      });
    });
    await flush();

    expect(remote.connection).not.toBe(pooled);
    expect(routeSocket.readyState).toBe(1);
    expect(controller.getSnapshot().hosts[0]?.borrowed).toBe(false);
  });
});
