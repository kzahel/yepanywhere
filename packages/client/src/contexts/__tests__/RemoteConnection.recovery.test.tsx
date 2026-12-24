// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useEffect, useState, type ReactNode } from "react";
import {
  MemoryRouter,
  Route,
  Routes,
  useNavigate,
  useLocation,
} from "react-router-dom";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  RemoteConnectionProvider,
  useRemoteConnection,
} from "../RemoteConnectionContext";
import { RelayConnectionGate } from "../../pages/RelayConnectionGate";
import { openRelayClientSocket } from "../../lib/connection/RelayClientSocket";
import {
  ScriptedResumeSocket,
  resumeSession,
} from "../../lib/connection/__tests__/ScriptedResumeSocket";
import {
  getSourceRuntimeRegistry,
  resetSourceRuntimeRegistryForTests,
} from "../../lib/sourceRuntime";
import {
  getHostByRelayUsername,
  upsertRelayHost,
  loadSavedHosts,
} from "../../lib/hostStorage";
import {
  resolveSourceKeyForSavedHost,
  resolveSourceKeyForUnsavedScope,
} from "../../lib/sourceIdentity";
import { ClientSummarySourceBinding } from "../ClientSummarySourceBinding";
import { useClientSummarySourceKey } from "../../lib/clientSummaryStore";
import { createManagedStream } from "../../lib/transport/ManagedStream";

// Mock only the paired socket acquisition and unrelated app shell, not the
// context, SRP implementation, transport, manager, route gate, or storage.
vi.mock("../../lib/connection/RelayClientSocket", () => ({
  openRelayClientSocket: vi.fn(),
}));
vi.mock("../../RemoteApp", () => ({
  ConnectedAppContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const credentialsKey = "yep-anywhere-remote-credentials";
const relayUrl = "wss://test-relay/ws";
let host: ReturnType<typeof upsertRelayHost>;
let sockets: ScriptedResumeSocket[];
let mode: ScriptedResumeSocket["mode"] | "offline";

async function flush() {
  await act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });
}
function Page() {
  const { connection } = useRemoteConnection();
  const [draft, setDraft] = useState("");
  const [events, setEvents] = useState(0);
  useEffect(() => {
    const transport = getSourceRuntimeRegistry().getOrCreateSourceTransport(
      resolveSourceKeyForSavedHost(host),
    );
    const stream = createManagedStream(transport, {
      subscribe: ({ handlers }) => transport.subscribeActivity(handlers),
      onEvent: () => setEvents((n) => n + 1),
    });
    stream.start();
    return () => stream.close();
  }, []);
  return (
    <>
      <textarea
        aria-label="Draft"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
      <output data-testid="events">{events}</output>
      <output>{connection ? "attached" : "detached"}</output>
    </>
  );
}
function App() {
  return (
    <MemoryRouter initialEntries={["/-/relay/test-host/inbox"]}>
      <RemoteConnectionProvider>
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
    </MemoryRouter>
  );
}
beforeEach(() => {
  vi.useFakeTimers();
  // Node's TextEncoder returns a different realm's Uint8Array under jsdom.
  // Convert at the test boundary so real NaCl receives this realm's arrays.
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
  host = upsertRelayHost({
    relayUrl,
    relayUsername: "test-host",
    srpUsername: "test-host",
    session: { ...resumeSession },
  });
  localStorage.setItem(
    credentialsKey,
    JSON.stringify({
      wsUrl: relayUrl,
      username: "test-host",
      mode: "relay",
      relayUsername: "test-host",
      session: resumeSession,
    }),
  );
  getSourceRuntimeRegistry().registerSourceTransport(
    resolveSourceKeyForSavedHost(host),
    {
      kind: "secure",
      options: {
        connectionManagerConfig: {
          maxAttempts: 1,
          baseDelayMs: 1,
          jitterFactor: 0,
        },
      },
    },
  );
  sockets = [];
  mode = "ok";
  vi.mocked(openRelayClientSocket).mockImplementation(async () => {
    if (mode === "offline")
      throw new Error("Failed to connect to relay server");
    const socket = new ScriptedResumeSocket();
    socket.mode = mode;
    sockets.push(socket);
    return socket as unknown as WebSocket;
  });
});
afterEach(() => {
  cleanup();
  resetSourceRuntimeRegistryForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("remote recovery ownership", () => {
  it.each([
    { endpoint: relayUrl, identity: "another-user" },
    { endpoint: "wss://another-relay/ws", identity: "test-host" },
  ])(
    "temporary relay scope $endpoint / $identity owns its runtime without overwriting saved credentials",
    async ({ endpoint, identity }) => {
      let state: ReturnType<typeof useRemoteConnection> | undefined;
      let navigate: ReturnType<typeof useNavigate> | undefined;
      function Probe() {
        state = useRemoteConnection();
        navigate = useNavigate();
        const source = useClientSummarySourceKey();
        const location = useLocation();
        return (
          <>
            <ClientSummarySourceBinding />
            <output data-testid="source">{source}</output>
            <output data-testid="location">
              {location.pathname}
              {location.search}
            </output>
          </>
        );
      }
      render(
        <MemoryRouter initialEntries={["/login/relay"]}>
          <RemoteConnectionProvider>
            <Probe />
            <Routes>
              <Route
                path="/-/relay/:relayUsername"
                element={<RelayConnectionGate />}
              >
                <Route path="inbox" element={<div>Scoped content</div>} />
              </Route>
              <Route path="/login/relay" element={<div>Scoped login</div>} />
            </Routes>
          </RemoteConnectionProvider>
        </MemoryRouter>,
      );
      await act(async () => {
        await state!.connectViaRelay({
          relayUrl,
          relayUsername: "test-host",
          srpUsername: "test-host",
          srpPassword: "",
          session: resumeSession,
          rememberMe: true,
        });
      });
      const saved = localStorage.getItem("yep-anywhere-saved-hosts");
      await act(async () => {
        await state!.connectViaRelay({
          relayUrl: endpoint,
          relayUsername: "test-host",
          srpUsername: identity,
          srpPassword: "",
          session: { ...resumeSession, username: identity },
          rememberMe: false,
        });
        navigate!("/-/relay/test-host/inbox");
      });
      await flush();
      const expected = resolveSourceKeyForUnsavedScope({
        mode: "relay",
        endpoint,
        relayUsername: "test-host",
        identity,
      });
      expect(state!.currentHostId).toBeNull();
      expect(state!.activeSourceKey).toBe(expected);
      expect(screen.getByTestId("source").textContent).toBe(expected);
      const transport =
        getSourceRuntimeRegistry().getOrCreateSourceTransport(expected);
      await expect(transport.fetch("/api/scope-probe")).resolves.toMatchObject({
        authenticated: true,
      });
      expect(sockets[0]!.sent).not.toContainEqual(
        expect.objectContaining({ type: "request", path: "/api/scope-probe" }),
      );
      expect(sockets[1]!.sent).toContainEqual(
        expect.objectContaining({ type: "request", path: "/api/scope-probe" }),
      );
      expect(localStorage.getItem("yep-anywhere-saved-hosts")).toBe(saved);
      expect(loadSavedHosts().hosts).toHaveLength(1);
      act(() => sockets[1]!.close(4001));
      await flush();
      expect(state!.connection).toBeNull();
      expect(state!.activeSourceKey).toBe(expected);
      expect(screen.getByText("Scoped content")).toBeTruthy();
      act(() => window.dispatchEvent(new Event("online")));
      await flush();
      expect(sockets).toHaveLength(2);
      expect(state!.autoResumeError?.serverUrl).toBe(endpoint);
      fireEvent.click(screen.getByRole("button", { name: "hostOfflineRetry" }));
      await flush();
      expect(sockets).toHaveLength(2);
      expect(screen.getByText("Scoped login")).toBeTruthy();
      const target = screen.getByTestId("location").textContent!;
      const params = new URLSearchParams(target.split("?")[1]);
      expect(params.get("r")).toBe(endpoint);
      expect(params.get("as") ?? "test-host").toBe(identity);
      expect(localStorage.getItem("yep-anywhere-saved-hosts")).toBe(saved);
      act(() => sockets[0]!.close());
    },
  );

  it("retains context, draft and storage across exhausted retries and restores live subscriptions", async () => {
    render(<App />);
    await flush();
    expect(screen.getByText("attached")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Draft"), {
      target: { value: "unsaved" },
    });
    mode = "offline";
    act(() => sockets[0]?.close(1006));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    await flush();
    expect(screen.getByText("attached")).toBeTruthy();
    expect(
      JSON.parse(localStorage.getItem(credentialsKey) ?? "{}").session
        .sessionId,
    ).toBe(resumeSession.sessionId);
    mode = "ok";
    act(() => window.dispatchEvent(new Event("online")));
    await flush();
    expect(sockets).toHaveLength(2);
    expect((screen.getByLabelText("Draft") as HTMLTextAreaElement).value).toBe(
      "unsaved",
    );
    const latest = sockets[1]!;
    expect(latest.subscriptions.size).toBe(1);
    const before = Number(screen.getByTestId("events").textContent);
    await act(async () => {
      latest.event([...latest.subscriptions][0]!);
    });
    await flush();
    expect(Number(screen.getByTestId("events").textContent)).toBeGreaterThan(
      before,
    );
  });

  it("keeps both stored credentials after resume timeout and recovers without login", async () => {
    mode = "silent";
    render(<App />);
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await flush();
    expect(screen.queryByText("Login route")).toBeNull();
    expect(
      JSON.parse(localStorage.getItem(credentialsKey) ?? "{}").session
        .sessionId,
    ).toBe(resumeSession.sessionId);
    expect(getHostByRelayUsername("test-host")?.session?.sessionId).toBe(
      resumeSession.sessionId,
    );
    const retry = screen.getByRole("button", { name: "hostOfflineRetry" });
    fireEvent.pointerDown(retry);
    fireEvent.keyDown(retry, { key: "Enter" });
    await flush();
    expect(screen.getByRole("button", { name: "hostOfflineRetry" })).toBe(
      retry,
    );
    expect(sockets).toHaveLength(1);
    mode = "ok";
    act(() => window.dispatchEvent(new Event("online")));
    await flush();
    expect(screen.getByText("attached")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("makes one route acquisition per failed Retry while the relay stays offline", async () => {
    // Browsers run credential capture under an asynchronous Web Lock, so the
    // gate's render and its failure observe different scope captures. That
    // churn must not start another attempt.
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (_name: string, fn: () => unknown) =>
          Promise.resolve().then(fn),
      },
    });
    onTestFinished(() => {
      delete (navigator as { locks?: unknown }).locks;
    });
    vi.mocked(openRelayClientSocket).mockClear();
    mode = "offline";
    render(<App />);
    await flush();
    expect(openRelayClientSocket).toHaveBeenCalledTimes(1);

    for (const expectedCalls of [2, 3]) {
      fireEvent.click(screen.getByRole("button", { name: "hostOfflineRetry" }));
      await flush();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(openRelayClientSocket).toHaveBeenCalledTimes(expectedCalls);
      expect(
        screen.getByRole("button", { name: "hostOfflineRetry" }),
      ).toBeTruthy();
    }

    mode = "ok";
    fireEvent.click(screen.getByRole("button", { name: "hostOfflineRetry" }));
    await flush();
    expect(screen.getByText("attached")).toBeTruthy();
    expect(openRelayClientSocket).toHaveBeenCalledTimes(4);
  });

  it("sends an explicit rejection to login and does not automatically retry it", async () => {
    mode = "rejected";
    render(<App />);
    await flush();
    expect(screen.getByText("Login route")).toBeTruthy();
    expect(getHostByRelayUsername("test-host")?.session).toBeUndefined();
    expect(
      JSON.parse(localStorage.getItem(credentialsKey) ?? "{}").session,
    ).toBeUndefined();
    act(() => window.dispatchEvent(new Event("online")));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120000);
    });
    expect(sockets).toHaveLength(1);
  });

  it("retries transient server_offline during relay auto-resume before showing HostOfflineModal", async () => {
    vi.mocked(openRelayClientSocket).mockClear();
    let offlineRemaining = 1;
    vi.mocked(openRelayClientSocket).mockImplementation(async () => {
      if (offlineRemaining > 0) {
        offlineRemaining -= 1;
        throw new Error("server_offline");
      }
      const socket = new ScriptedResumeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });

    render(<App />);
    await flush();
    expect(openRelayClientSocket).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("button", { name: "hostOfflineRetry" }),
    ).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    await flush();
    expect(openRelayClientSocket).toHaveBeenCalledTimes(2);
    expect(screen.getByText("attached")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "hostOfflineRetry" }),
    ).toBeNull();
  });

  it("surfaces HostOfflineModal after exhausting brief server_offline retries", async () => {
    vi.mocked(openRelayClientSocket).mockClear();
    vi.mocked(openRelayClientSocket).mockRejectedValue(
      new Error("server_offline"),
    );

    render(<App />);
    await flush();
    expect(openRelayClientSocket).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    await flush();
    expect(openRelayClientSocket).toHaveBeenCalledTimes(2);
    expect(
      screen.queryByRole("button", { name: "hostOfflineRetry" }),
    ).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    await flush();
    expect(openRelayClientSocket).toHaveBeenCalledTimes(3);
    expect(
      screen.getByRole("button", { name: "hostOfflineRetry" }),
    ).toBeTruthy();
  });
});
