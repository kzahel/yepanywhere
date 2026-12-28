// @vitest-environment jsdom

import { DEFAULT_RELAY_URL } from "@yep-anywhere/shared";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type VersionInfo, fetchJSON } from "../../api/client";
import type { ServerSettings } from "../../api/serverSettingsClient";
import { RemoteAccessSetup } from "../RemoteAccessSetup";

const customRelayUrl = "wss://relay.example.org/ws";
const customYaUrl = "https://ya.example.org";
const password = "example-password";

const { mockUpdateSetting, confirmDialog, state } = vi.hoisted(() => ({
  mockUpdateSetting: vi.fn(),
  confirmDialog: vi.fn(),
  state: {
    version: null as VersionInfo | null,
    settings: {} as ServerSettings,
  },
}));

vi.mock("../../hooks/useServerSettings", () => ({
  useServerSettings: () => ({
    settings: state.settings,
    isLoading: false,
    updateSetting: mockUpdateSetting,
  }),
}));

vi.mock("../../hooks/useVersion", () => ({
  useVersion: () => ({ version: state.version }),
}));

vi.mock("../ui/ConfirmDialog", () => ({ confirmDialog }));

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  fetchJSON: vi.fn(),
}));

vi.mock("../../i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

function version(directOnly: boolean): VersionInfo {
  return {
    current: directOnly ? "0.15.2" : "0.15.1",
    latest: null,
    updateAvailable: false,
  };
}

const relayServer = () =>
  screen.getByLabelText<HTMLSelectElement>("remoteSetupRelayServer");
const usernameInput = () =>
  screen.getByLabelText<HTMLInputElement>("remoteSetupUsername");
const relayUrlInput = () =>
  screen.getByLabelText<HTMLInputElement>("remoteSetupCustomRelayUrl");
const yaUrlInput = () =>
  screen.getByLabelText<HTMLInputElement>("remoteSetupCustomYaClientUrl");
const save = () =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "remoteSetupUpdate" }));
  });
const edit = (input: HTMLElement, value: string) =>
  fireEvent.change(input, { target: { value } });

function setPassword(label: string) {
  edit(screen.getByLabelText(label), password);
  edit(screen.getByLabelText("remoteSetupConfirmPassword"), password);
}

function writes() {
  return vi
    .mocked(fetchJSON)
    .mock.calls.flatMap(([path, init]) =>
      init?.method
        ? [
            [
              path,
              init.method,
              init.body ? JSON.parse(String(init.body)) : null,
            ],
          ]
        : [],
    );
}

describe("RemoteAccessSetup", () => {
  let config: {
    enabled: boolean;
    username: string | null;
    configured?: boolean;
    relayEnabled?: boolean;
    savedRelayUrl?: string | null;
  };
  let relayStatus: "waiting" | "connecting";
  let refuseRelayDisconnect: boolean;
  /** Makes loading the current settings fail. */
  let unreachable: boolean;

  beforeEach(() => {
    state.version = version(true);
    state.settings = { yaClientBaseUrl: customYaUrl } as ServerSettings;
    mockUpdateSetting.mockReset();
    confirmDialog.mockReset().mockResolvedValue(true);
    config = {
      enabled: true,
      configured: true,
      username: "my-server",
      relayEnabled: true,
      savedRelayUrl: customRelayUrl,
    };
    relayStatus = "waiting";
    refuseRelayDisconnect = false;
    unreachable = false;
    vi.mocked(fetchJSON)
      .mockReset()
      .mockImplementation(async (path, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const [route, query] = path.split("?");
        switch (route) {
          case "/remote-access/config":
            if (unreachable) throw new Error("offline");
            return { ...config };
          case "/remote-access/relay":
            if (init?.method === "PUT") {
              if (refuseRelayDisconnect && !query) {
                throw Object.assign(new Error("Relay will disconnect"), {
                  reason: "connection-impact",
                  connectionImpact: [{ kind: "relay-disconnected" }],
                });
              }
              config.relayEnabled = body.enabled !== false;
              if (body.url) config.savedRelayUrl = body.url;
              return { success: true };
            }
            return {
              relay:
                config.relayEnabled === false
                  ? null
                  : {
                      url: config.savedRelayUrl ?? customRelayUrl,
                      username: config.username,
                    },
            };
          case "/remote-access/relay/status":
            return { status: relayStatus, error: null, reconnectAttempts: 0 };
          case "/remote-access/sessions":
            return { sessions: [] };
          case "/remote-access/configure":
            config.enabled = true;
            config.configured = true;
            config.username = body.username ?? config.username;
            config.relayEnabled = body.relayEnabled ?? config.relayEnabled;
            config.savedRelayUrl = body.relayUrl ?? config.savedRelayUrl;
            return { success: true, username: config.username };
          case "/remote-access/enable":
            config.enabled = true;
            return { success: true };
          default:
            throw new Error(`Unexpected request: ${path}`);
        }
      });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  async function openSetup() {
    render(<RemoteAccessSetup yaClientInfo={<p>YA client information</p>} />);
    await screen.findByLabelText("remoteSetupRelayServer");
  }

  it("offers Direct-only when the server advertises it", async () => {
    await openSetup();

    expect(
      screen.getByRole("option", { name: "remoteSetupRelayNone" }),
    ).toBeTruthy();
    expect(screen.getByText(/^https:\/\/ya\.example\.org/).textContent).toBe(
      "https://ya.example.org/login/relay?u=my-server&r=wss%3A%2F%2Frelay.example.org%2Fws",
    );
    expect(
      screen.queryByRole("button", { name: "remoteSetupUpdate" }),
    ).toBeNull();
  });

  it("shows relay mode and sends legacy payloads when relayEnabled is absent on an older server", async () => {
    state.version = version(false);
    config = { enabled: true, username: "my-server" };
    await openSetup();

    expect(
      screen.queryByRole("option", { name: "remoteSetupRelayNone" }),
    ).toBeNull();
    expect(relayServer().value).toBe("custom");
    expect(screen.getByText("remoteSetupStatusConnected")).toBeTruthy();
    edit(relayServer(), "default");
    setPassword("remoteSetupNewPassword");
    await save();
    await waitFor(() =>
      expect(writes()).toEqual([
        [
          "/remote-access/relay",
          "PUT",
          { url: DEFAULT_RELAY_URL, username: "my-server" },
        ],
        ["/remote-access/configure", "POST", { password }],
      ]),
    );
  });

  const unconfigured = {
    enabled: false,
    configured: false,
    relayEnabled: false,
    savedRelayUrl: null,
    username: null,
  };

  it("starts a new account on the default relay", async () => {
    config = { ...unconfigured };
    await openSetup();
    expect(relayServer().value).toBe("default");
    expect(
      screen.queryByRole("button", { name: "remoteSetupUpdate" }),
    ).toBeNull();

    edit(usernameInput(), "new-host");
    setPassword("remoteSetupPassword");
    await save();
    expect(writes()).toEqual([
      [
        "/remote-access/configure",
        "POST",
        {
          username: "new-host",
          password,
          relayEnabled: true,
          relayUrl: DEFAULT_RELAY_URL,
        },
      ],
    ]);
  });

  it("shows None for an account already in Direct-only mode", async () => {
    config.relayEnabled = false;
    await openSetup();
    expect(relayServer().value).toBe("none");
    expect(screen.getByText("remoteSetupStatusDirectOnly")).toBeTruthy();
  });

  it("changes only the password when only that was edited", async () => {
    await openSetup();
    // Switched to Direct-only and renamed from another device meanwhile.
    config.relayEnabled = false;
    config.username = "renamed-host";
    setPassword("remoteSetupNewPassword");
    await save();
    expect(writes()).toEqual([
      ["/remote-access/configure", "POST", { password }],
    ]);
    await screen.findByText("remoteSetupStatusDirectOnly");
    expect(usernameInput().value).toBe("renamed-host");
  });

  it("keeps the entries of a save whose result cannot be loaded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await openSetup();
    unreachable = true;
    edit(relayServer(), "none");
    await save();
    expect(screen.getByRole("alert").textContent).toBe(
      "remoteSetupErrorReload",
    );
    expect(relayServer().value).toBe("none");

    unreachable = false;
    await save();
    await screen.findByText("remoteSetupStatusDirectOnly");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("configures a Direct-only account atomically, with relay controls and requests hidden", async () => {
    state.version = null;
    config = { ...unconfigured };
    await openSetup();

    expect(
      screen.queryByRole("button", { name: "remoteSetupUpdate" }),
    ).toBeNull();
    edit(relayServer(), "custom");
    edit(relayUrlInput(), "");
    edit(yaUrlInput(), "");
    edit(relayServer(), "none");

    edit(usernameInput(), "direct-host");
    setPassword("remoteSetupPassword");
    await save();

    await screen.findByText("remoteSetupStatusDirectOnly");
    expect(writes()).toEqual([
      [
        "/remote-access/configure?confirmConnectionImpact=1",
        "POST",
        { username: "direct-host", password, relayEnabled: false },
      ],
    ]);
    expect(screen.queryByLabelText("remoteSetupCustomRelayUrl")).toBeNull();
    expect(screen.queryByLabelText("remoteSetupYaClient")).toBeNull();
    expect(screen.queryByLabelText("remoteSetupCustomYaClientUrl")).toBeNull();
    expect(screen.queryByText("YA client information")).toBeNull();
    expect(screen.queryByText("remoteSetupConnectFrom")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "remoteSetupShowQr" }),
    ).toBeNull();
    expect(screen.getByText("remoteSetupDirectOnlyInfo")).toBeTruthy();
    expect(vi.mocked(fetchJSON).mock.calls.map(([path]) => path)).not.toContain(
      "/remote-access/relay/status",
    );
    expect(mockUpdateSetting).not.toHaveBeenCalled();
  });

  it("confirms disconnecting the relay, then restores the saved custom URL with explicit enable", async () => {
    await openSetup();
    setPassword("remoteSetupNewPassword");
    await save();
    fireEvent.click(
      await screen.findByRole("button", { name: "remoteSetupShowQr" }),
    );
    expect(
      screen.getByRole("button", { name: "remoteSetupHideQr" }),
    ).toBeTruthy();

    vi.mocked(fetchJSON).mockClear();
    refuseRelayDisconnect = true;
    edit(relayServer(), "none");
    expect(
      screen.queryByRole("button", { name: "remoteSetupHideQr" }),
    ).toBeNull();
    await save();
    await screen.findByText("remoteSetupStatusDirectOnly");
    expect(confirmDialog).toHaveBeenCalledTimes(1);
    expect(writes()).toEqual([
      ["/remote-access/relay", "PUT", { enabled: false }],
      [
        "/remote-access/relay?confirmConnectionImpact=1",
        "PUT",
        { enabled: false },
      ],
    ]);

    refuseRelayDisconnect = false;
    vi.mocked(fetchJSON).mockClear();
    edit(relayServer(), "custom");
    expect(relayUrlInput().value).toBe(customRelayUrl);
    await save();
    await screen.findByText("remoteSetupStatusConnected");
    expect(writes()).toEqual([
      [
        "/remote-access/relay",
        "PUT",
        { enabled: true, url: customRelayUrl, username: "my-server" },
      ],
    ]);
    expect(
      screen.queryByRole("button", { name: "remoteSetupShowQr" }),
    ).toBeNull();
  });

  it("renames in relay mode without a new password, and requires a password in Direct-only mode", async () => {
    await openSetup();
    edit(usernameInput(), "new-owner");
    await save();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "remoteSetupUpdate" }),
      ).toBeNull(),
    );
    expect(writes()).toEqual([
      [
        "/remote-access/relay",
        "PUT",
        { enabled: true, url: customRelayUrl, username: "new-owner" },
      ],
    ]);

    vi.mocked(fetchJSON).mockClear();
    edit(relayServer(), "none");
    edit(usernameInput(), "direct-owner");
    await save();
    expect(screen.getByRole("alert").textContent).toContain(
      "remoteSetupErrorUsernameNeedsPassword",
    );
    expect(writes()).toEqual([]);

    setPassword("remoteSetupNewPassword");
    await save();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "remoteSetupUpdate" }),
      ).toBeNull(),
    );
    expect(writes()).toEqual([
      [
        "/remote-access/configure",
        "POST",
        { username: "direct-owner", password, relayEnabled: false },
      ],
    ]);
  });

  it("checks a pending relay again only after the last check finished", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    relayStatus = "connecting";
    render(<RemoteAccessSetup />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    const answer = vi.mocked(fetchJSON).getMockImplementation()!;
    let finishCheck = () => {};
    const slow = new Promise<void>((resolve) => {
      finishCheck = resolve;
    });
    let checks = 0;
    vi.mocked(fetchJSON).mockImplementation(async (path, init) => {
      if (path === "/remote-access/config") {
        checks++;
        await slow;
      }
      return answer(path, init);
    });

    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(checks).toBe(1);
    finishCheck();
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(checks).toBe(2);
    cleanup();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(checks).toBe(2);
  });

  it("keeps pending input when a two-second status refresh returns", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    relayStatus = "connecting";
    render(<RemoteAccessSetup />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    const input = usernameInput();
    input.focus();
    edit(input, "edited-host");
    edit(relayUrlInput(), "wss://edited.example.org/ws");
    edit(yaUrlInput(), "https://client.example.org");

    relayStatus = "waiting";
    await act(() => vi.advanceTimersByTimeAsync(2000));

    expect(screen.getByText("remoteSetupStatusConnected")).toBeTruthy();
    expect(document.activeElement).toBe(input);
    expect(usernameInput().value).toBe("edited-host");
    expect(relayUrlInput().value).toBe("wss://edited.example.org/ws");
    expect(yaUrlInput().value).toBe("https://client.example.org");
  });

  it("saves pending mode changes before enabling Remote Access without a new password", async () => {
    config.enabled = false;
    await openSetup();
    edit(relayServer(), "none");
    fireEvent.click(screen.getByRole("switch", { name: "Remote Access" }));

    await screen.findByText("remoteSetupStatusDirectOnly");
    expect(writes()).toEqual([
      ["/remote-access/relay", "PUT", { enabled: false }],
      ["/remote-access/enable", "POST", null],
    ]);
  });

  it("normalizes bare custom YA hosts before saving", async () => {
    state.settings = {} as ServerSettings;
    await openSetup();
    edit(screen.getByLabelText("remoteSetupYaClient"), "custom");
    edit(yaUrlInput(), "ya.example.org");
    await save();

    await waitFor(() =>
      expect(mockUpdateSetting).toHaveBeenCalledWith(
        "yaClientBaseUrl",
        customYaUrl,
      ),
    );
    expect(writes()).toEqual([]);
  });
});
