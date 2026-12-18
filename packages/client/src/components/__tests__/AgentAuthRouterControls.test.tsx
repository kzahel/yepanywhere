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
import type {
  AgentAuthRouterRecovery,
  AgentAuthRouterStatus,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import english from "../../i18n/en.json";
import { AgentAuthRouterSettings } from "../AgentAuthRouterControls";

const fixture = vi.hoisted(() => ({
  source: "host:first",
  capabilities: ["agent-auth-router", "agent-auth-router-recovery"],
  hosted: { connect: vi.fn(), pairing: vi.fn(), cancel: vi.fn() },
  api: {
    routerStatus: vi.fn(),
    routerConnectionsRecovery: vi.fn(),
    routerConnectionOverview: vi.fn(),
    routerConnectLocal: vi.fn(),
    routerConnectHosted: vi.fn(),
    routerUpdateConnection: vi.fn(),
    routerConnectionPairing: vi.fn(),
    routerCancelConnectionPairing: vi.fn(),
    routerDisconnectConnection: vi.fn(),
    routerRecovery: vi.fn(),
    routerConnect: vi.fn(),
    routerDisconnect: vi.fn(),
    routerRetryCancellations: vi.fn(),
    routerAccounts: vi.fn(),
    routerCatalog: vi.fn(),
    routerQuotas: vi.fn(),
    routerOverview: vi.fn(),
    routerRefreshOverview: vi.fn(),
    routerSavePool: vi.fn(),
    routerRemovePool: vi.fn(),
  },
}));
const translate = (key: string, params?: Record<string, unknown>) => {
  let value = (english as Record<string, string>)[key] ?? key;
  for (const [name, replacement] of Object.entries(params ?? {}))
    value = value.replace(`{${name}}`, String(replacement));
  return value;
};
vi.mock("../../api/client", () => ({ api: fixture.api }));
vi.mock("../../api/hostedRouter", () => ({ hostedRouterApi: fixture.hosted }));
vi.mock("../../hooks/useVersion", () => ({
  useVersion: () => ({ version: { capabilities: fixture.capabilities } }),
}));
vi.mock("../../lib/clientSummaryStore", () => ({
  useClientSummarySourceKey: () => fixture.source,
}));
vi.mock("../../i18n", () => ({ useI18n: () => ({ t: translate }) }));
let recovery: AgentAuthRouterRecovery;
beforeEach(() => {
  vi.resetAllMocks();
  fixture.source = "host:first";
  fixture.capabilities = ["agent-auth-router", "agent-auth-router-recovery"];
  recovery = {
    state: "connected",
    routerId: "router",
    reachable: true,
    checkedAt: "2026-10-03T08:00:00Z",
    pendingCancellations: 0,
    accounts: [
      { id: "work", provider: "codex", enabled: true, renewal: "manual" },
    ],
  };
  fixture.api.routerRecovery.mockImplementation(async () =>
    structuredClone(recovery),
  );
  fixture.api.routerStatus.mockResolvedValue({
    state: "connected",
    routerId: "router",
  });
  fixture.api.routerAccounts.mockResolvedValue({ accounts: recovery.accounts });
  fixture.api.routerCatalog.mockResolvedValue({
    models: [{ id: "model", name: "Model" }],
  });
});
afterEach(cleanup);

it("distinguishes saved pairing from reachability and refreshes disabled accounts explicitly", async () => {
  recovery.reachable = false;
  recovery.accounts = [];
  recovery.issue = {
    code: "unavailable",
    message: "Start AAR on the YA server, then retry.",
  };
  render(<AgentAuthRouterSettings />);
  await screen.findByText("Start AAR on the YA server, then retry.");
  expect(screen.getByText("Paired with local router")).toBeTruthy();
  expect(screen.queryByText(/Router reachable/)).toBeNull();
  // Trouble shows the socket choice and Retry without asking.
  expect(screen.getByRole("button", { name: "Retry connection" })).toBeTruthy();
  expect(fixture.api.routerRetryCancellations).not.toHaveBeenCalled();
  recovery.reachable = true;
  delete recovery.issue;
  recovery.accounts = [
    { id: "work", provider: "codex", enabled: false, renewal: "manual" },
  ];
  fireEvent.click(screen.getByRole("button", { name: "Check status" }));
  await screen.findByText(english.routerAccountDisabled);
  expect(
    (screen.getByRole("button", { name: "Refresh usage" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(fixture.api.routerRecovery).toHaveBeenCalledTimes(2);
});

it("keeps a healthy pairing compact and rereads pools on Check status", async () => {
  fixture.capabilities.push("agent-auth-router-pools");
  recovery.customSocket = false;
  fixture.api.routerOverview.mockResolvedValue({
    pools: [],
    accounts: [],
    canManagePools: false,
  });
  render(<AgentAuthRouterSettings />);
  const checked = new Date(recovery.checkedAt).toLocaleTimeString();
  await screen.findByText(
    `Router reachable. Granted accounts checked at ${checked}.`,
  );
  expect(screen.getByText("~/.agent-auth-router/control.sock")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry connection" })).toBeNull();
  await screen.findByText(english.routerPoolEmptyGranted);
  const overviews = fixture.api.routerOverview.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Check status" }));
  await waitFor(() =>
    expect(fixture.api.routerOverview.mock.calls.length).toBeGreaterThan(
      overviews,
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Change socket" }));
  expect(screen.getByRole("textbox")).toBeTruthy();
});

it("retries only requested failed-launch cleanup, retaining a failed retry until acknowledgement", async () => {
  recovery.pendingCancellations = 2;
  render(<AgentAuthRouterSettings />);
  const retry = await screen.findByRole("button", {
    name: "Retry failed-launch cleanup",
  });
  fixture.api.routerRetryCancellations.mockRejectedValueOnce(
    new Error("Router unavailable; retry after starting AAR."),
  );
  fireEvent.click(retry);
  await screen.findByRole("alert");
  expect(screen.getByText("Failed-launch cleanup pending: 2")).toBeTruthy();
  fixture.api.routerRetryCancellations.mockImplementationOnce(async () => {
    recovery.pendingCancellations = 0;
    return { state: "connected", routerId: "router" };
  });
  await waitFor(() =>
    expect((retry as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(retry);
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Retry failed-launch cleanup" }),
    ).toBeNull(),
  );
  expect(fixture.api.routerRetryCancellations).toHaveBeenCalledTimes(2);
  expect(fixture.api.routerConnect).not.toHaveBeenCalled();
});

it("shows durable pending revocation after a disconnect fails, and offers only finishing it", async () => {
  render(<AgentAuthRouterSettings />);
  const disconnect = await screen.findByRole("button", {
    name: "Disconnect router",
  });
  fixture.api.routerDisconnect.mockImplementationOnce(async () => {
    recovery.state = "revocation-pending";
    recovery.reachable = false;
    recovery.accounts = [];
    throw new Error("Router unavailable");
  });
  fireEvent.click(disconnect);
  const finish = await screen.findByRole("button", {
    name: "Finish disconnecting",
  });
  expect(screen.getByText(english.routerRevocationHelp)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry connection" })).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  fixture.api.routerDisconnect.mockImplementationOnce(async () => {
    recovery.state = "disconnected";
    return { state: "disconnected", routerId: "router" };
  });
  await waitFor(() =>
    expect((finish as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(finish);
  await screen.findByRole("button", { name: "Connect local router" });
});

it("makes no recovery request on an older capable server", async () => {
  fixture.capabilities = ["agent-auth-router"];
  render(<AgentAuthRouterSettings />);
  await screen.findByText("codex · work");
  expect(screen.getByText(english.routerLegacyStatus)).toBeTruthy();
  expect(fixture.api.routerRecovery).not.toHaveBeenCalled();
  expect(fixture.api.routerRetryCancellations).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Check status" }));
  await waitFor(() =>
    expect(fixture.api.routerAccounts).toHaveBeenCalledTimes(2),
  );
  expect(fixture.api.routerRecovery).not.toHaveBeenCalled();
});

it("discards old-source mutation results without starting follow-up requests on the next source", async () => {
  let finish!: () => void;
  fixture.api.routerConnect.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<AgentAuthRouterSettings />);
  await screen.findByText("codex · work");
  fireEvent.click(screen.getByRole("button", { name: "Change socket" }));
  fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));
  fixture.source = "host:second";
  recovery.accounts = [];
  recovery.state = "disconnected";
  view.rerender(<AgentAuthRouterSettings />);
  await screen.findByRole("button", { name: "Connect local router" });
  const reads = fixture.api.routerRecovery.mock.calls.length;
  await act(async () => {
    finish();
  });
  expect(fixture.api.routerRecovery).toHaveBeenCalledTimes(reads);
  expect(screen.queryByText("codex · work")).toBeNull();
});

it("does not request pool APIs from a server without the exact pool capability", async () => {
  render(<AgentAuthRouterSettings />);
  await screen.findByText("Paired with local router");
  expect(fixture.api.routerOverview).not.toHaveBeenCalled();
  expect(fixture.api.routerConnectionsRecovery).not.toHaveBeenCalled();
  expect(screen.queryByText("Pools and usage")).toBeNull();
});

it("reads cached pool usage and refreshes only after an explicit action", async () => {
  fixture.capabilities.push("agent-auth-router-pools");
  fixture.api.routerOverview.mockResolvedValue({
    pools: [],
    accounts: [
      {
        ...recovery.accounts[0],
        freshness: "stale",
        models: [],
        catalogAt: null,
        quota: { observedAt: recovery.checkedAt },
        windows: [
          {
            bucket: "codex:primary",
            remainingPercent: 75,
            usedPercent: 25,
            resetsAt: null,
            scope: "all",
          },
        ],
        attemptedAt: null,
        error:
          "Quota refresh unavailable: app-server quota process failed (exit 3)",
      },
    ],
  });
  render(<AgentAuthRouterSettings />);
  await screen.findByText("75% remaining");
  expect(
    screen.getByText(/app-server quota process failed \(exit 3\)/),
  ).toBeTruthy();
  expect(fixture.api.routerRefreshOverview).not.toHaveBeenCalled();
  expect(screen.getByText(/Stale observation/)).toBeTruthy();
  let finish!: () => void;
  fixture.api.routerRefreshOverview.mockImplementationOnce(
    () => new Promise<void>((done) => (finish = done)),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh usage" }));
  await waitFor(() =>
    expect(fixture.api.routerRefreshOverview).toHaveBeenCalledWith({
      accountId: "work",
    }),
  );
  // A slow account refresh locks only its own button.
  expect(
    (
      screen.getByRole("button", {
        name: "Refreshing usage…",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  expect(
    (
      screen.getByRole("button", {
        name: "Reload overview",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(false);
  await act(async () => finish());
  await screen.findByRole("button", { name: "Refresh usage" });
});

it("does not follow an old source's pool refresh with a request to the new source", async () => {
  fixture.capabilities.push("agent-auth-router-pools");
  fixture.api.routerOverview.mockResolvedValue({
    pools: [],
    accounts: [
      {
        ...recovery.accounts[0],
        freshness: "unknown",
        models: [],
        catalogAt: null,
        quota: null,
        windows: [],
        attemptedAt: null,
        error: null,
      },
    ],
  });
  let resolve!: () => void;
  fixture.api.routerRefreshOverview.mockImplementation(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      }),
  );
  const view = render(<AgentAuthRouterSettings />);
  await screen.findByText("Pools and usage");
  fireEvent.click(await screen.findByRole("button", { name: "Refresh usage" }));
  fixture.source = "host:second";
  view.rerender(<AgentAuthRouterSettings />);
  await waitFor(() =>
    expect(fixture.api.routerOverview).toHaveBeenCalledTimes(2),
  );
  await act(async () => resolve());
  expect(fixture.api.routerOverview).toHaveBeenCalledTimes(2);
});

it("restores a pending hosted code and re-pairs only after revocation is acknowledged", async () => {
  fixture.capabilities.push("agent-auth-router-hosted");
  Object.assign(recovery, {
    state: "pairing",
    connectionKind: "hosted",
    origin: "https://aar.example.com",
    host: "aar.example.com",
    pairingName: "YA fixture",
    pairing: {
      userCode: "ABCD-EFGH",
      verificationUri: "https://aar.example.com/#pair",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      interval: 5,
    },
    accounts: [],
  });
  render(<AgentAuthRouterSettings />);
  await screen.findByText("ABCD-EFGH");
  expect(screen.queryByRole("textbox")).toBeNull();
  recovery.state = "connected";
  delete recovery.pairing;
  recovery.issue = {
    code: "revoked",
    message: "The router removed this computer.",
  };
  fireEvent.click(screen.getByRole("button", { name: "Check status" }));
  const pair = await screen.findByRole("button", { name: "Pair again" });
  fixture.api.routerDisconnect.mockImplementation(async () => {
    recovery.state = "disconnected";
    return recovery;
  });
  fixture.hosted.connect.mockImplementation(async () => {
    recovery.state = "pairing";
    delete recovery.issue;
    return recovery;
  });
  fireEvent.click(pair);
  await waitFor(() =>
    expect(fixture.hosted.connect).toHaveBeenCalledWith(
      "https://aar.example.com",
      "YA fixture",
    ),
  );
  expect(fixture.api.routerDisconnect).toHaveBeenCalledTimes(1);
});

function setMultiRecovery(...routers: AgentAuthRouterRecovery[]) {
  fixture.capabilities.push("agent-auth-router-multi");
  fixture.api.routerConnectionsRecovery.mockImplementation(async () => ({
    routers: structuredClone(routers),
    defaultRouterId:
      routers.find((router) => router.isDefault)?.routerId ?? null,
    defaultPairingName: "YA on laptop",
  }));
  fixture.api.routerConnectionOverview.mockResolvedValue({
    pools: [],
    accounts: [],
    canManagePools: false,
  });
  return routers;
}

it("keeps independent router cards usable through partial failure, renaming and a default change", async () => {
  const local = {
    ...recovery,
    id: "local-connection",
    label: "Laptop",
    routerId: "local-router",
    isDefault: true,
  };
  const hosted: AgentAuthRouterRecovery = {
    ...recovery,
    id: "host-connection",
    label: "Work",
    nickname: "Work",
    routerId: "host-router",
    connectionKind: "hosted",
    host: "aar.example.com",
    reachable: false,
    accounts: [],
    issue: { code: "unavailable", message: "Work is offline." },
  };
  setMultiRecovery(local, hosted);
  fixture.api.routerUpdateConnection.mockImplementation(async (id, patch) => {
    expect(id).toBe("host-connection");
    if (patch.label !== undefined) {
      hosted.nickname = patch.label ?? undefined;
      hosted.label = patch.label ?? hosted.host;
    }
    if (patch.isDefault) {
      local.isDefault = false;
      hosted.isDefault = true;
    }
    return hosted;
  });
  const changed = vi.fn();
  window.addEventListener("router-connection-changed", changed);
  try {
    render(<AgentAuthRouterSettings />);
    const laptop = within(
      await screen.findByRole("region", { name: "Laptop" }),
    );
    const work = within(screen.getByRole("region", { name: "Work" }));
    expect(work.getByText("Work is offline.")).toBeTruthy();
    expect(laptop.getByText("Default")).toBeTruthy();
    await laptop.findByText(english.routerPoolEmptyGranted);
    expect(fixture.api.routerConnectionOverview).toHaveBeenCalledWith(
      "local-connection",
      {},
    );
    expect(fixture.api.routerOverview).not.toHaveBeenCalled();

    fireEvent.click(work.getByRole("button", { name: "Rename" }));
    fireEvent.change(
      work.getByRole("textbox", { name: "Nickname (optional)" }),
      { target: { value: "" } },
    );
    fireEvent.click(work.getByRole("button", { name: "Save nickname" }));
    expect(
      laptop.getByRole("button", { name: "Change socket" }),
    ).toHaveProperty("disabled", false);
    const renamed = within(
      await screen.findByRole("region", { name: "aar.example.com" }),
    );
    fireEvent.click(renamed.getByRole("button", { name: "Set as default" }));
    await renamed.findByText("Default");
    expect(laptop.queryByText("Default")).toBeNull();
    expect(fixture.api.routerUpdateConnection.mock.calls).toEqual([
      ["host-connection", { label: null }],
      ["host-connection", { isDefault: true }],
    ]);
    expect(changed).toHaveBeenCalledTimes(2);
  } finally {
    window.removeEventListener("router-connection-changed", changed);
  }
});

it("adds a local router on an empty installation, then pairs and cancels a second hosted router", async () => {
  const routers = setMultiRecovery();
  const local = {
    ...recovery,
    id: "local-id",
    label: "Local router",
    isDefault: true,
  };
  fixture.api.routerConnectLocal.mockImplementation(async () => {
    routers.push(local);
    return local;
  });
  const hosted: AgentAuthRouterRecovery = {
    ...recovery,
    id: "host-id",
    label: "Travel",
    host: "aar.example.com",
    connectionKind: "hosted",
    state: "pairing",
    reachable: null,
    pairing: {
      userCode: "ABCD-EFGH",
      verificationUri: "https://aar.example.com/#pair",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      interval: 5,
    },
  };
  fixture.api.routerConnectHosted.mockImplementation(async () => {
    routers.push(hosted);
    return hosted;
  });
  fixture.api.routerCancelConnectionPairing.mockImplementation(async () => {
    hosted.state = "revocation-pending";
    delete hosted.pairing;
    return hosted;
  });
  fixture.api.routerDisconnectConnection.mockImplementation(async () => {
    hosted.state = "disconnected";
    return hosted;
  });
  render(<AgentAuthRouterSettings />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Connect local router" }),
  );
  await screen.findByRole("region", { name: "Local router" });
  expect(fixture.api.routerConnectLocal).toHaveBeenCalledWith({});

  fireEvent.click(screen.getByRole("button", { name: "+ Add router" }));
  const add = within(screen.getByRole("form", { name: "Add router" }));
  fireEvent.click(add.getByRole("radio", { name: "Hosted" }));
  expect(add.getByRole("textbox", { name: "Name" })).toHaveProperty(
    "value",
    "YA on laptop",
  );
  fireEvent.change(add.getByRole("textbox", { name: "HTTPS router URL" }), {
    target: { value: "https://aar.example.com" },
  });
  fireEvent.change(add.getByRole("textbox", { name: "Nickname (optional)" }), {
    target: { value: "Travel" },
  });
  fireEvent.click(add.getByRole("button", { name: "Connect" }));
  const travel = within(await screen.findByRole("region", { name: "Travel" }));
  expect(travel.getByText("ABCD-EFGH")).toBeTruthy();
  expect(
    travel
      .getByRole("link", { name: "Open router dashboard" })
      .getAttribute("href"),
  ).toBe("https://aar.example.com/#pair");
  expect(fixture.api.routerConnectHosted).toHaveBeenCalledWith({
    url: "https://aar.example.com",
    name: "YA on laptop",
    label: "Travel",
  });

  fireEvent.click(travel.getByRole("button", { name: "Cancel" }));
  fireEvent.click(
    await travel.findByRole("button", { name: "Finish disconnecting" }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "Travel" })).toBeNull(),
  );
  expect(fixture.api.routerCancelConnectionPairing).toHaveBeenCalledWith(
    "host-id",
  );
  expect(fixture.api.routerDisconnectConnection).toHaveBeenCalledWith(
    "host-id",
  );
  expect(screen.getByRole("region", { name: "Local router" })).toBeTruthy();
});

it("polls only active hosted pairings and tears down polling at expiry or unmount", async () => {
  vi.useFakeTimers();
  try {
    const pairing: AgentAuthRouterRecovery = {
      ...recovery,
      id: "active",
      state: "pairing",
      connectionKind: "hosted",
      label: "Pairing router",
      pairing: {
        userCode: "ABCD-EFGH",
        verificationUri: "https://aar.example.com/#pair",
        expiresAt: new Date(Date.now() + 2500).toISOString(),
        interval: 1,
      },
    };
    setMultiRecovery(
      pairing,
      {
        ...pairing,
        id: "expired",
        label: "Expired router",
        pairingExpired: true,
      },
      {
        ...pairing,
        id: "pending",
        state: "revocation-pending",
        label: "Pending router",
        pairing: undefined,
      },
      { ...recovery, id: "healthy", label: "Healthy router" },
    );
    fixture.api.routerConnectionPairing.mockImplementation(async (id) => ({
      ...pairing,
      ...(id === "pending"
        ? { state: "revocation-pending", pairing: undefined }
        : {}),
      id,
    }));
    const view = render(<AgentAuthRouterSettings />);
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    const ids = fixture.api.routerConnectionPairing.mock.calls.map(
      ([id]) => id,
    );
    expect(ids.filter((id) => id === "active")).toHaveLength(3);
    expect(ids).not.toContain("healthy");
    expect(ids).not.toContain("expired");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(
      fixture.api.routerConnectionPairing.mock.calls.map(([id]) => id),
    ).toEqual(["active", "active", "active", "pending"]);
    view.unmount();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fixture.api.routerConnectionPairing).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});

it("checks at the hosted deadline, keeps Cancel available, and reports a dropped pairing after removing its card", async () => {
  vi.useFakeTimers();
  try {
    const pairing: AgentAuthRouterRecovery = {
      ...recovery,
      id: "work-connection",
      state: "pairing",
      connectionKind: "hosted",
      label: "Work",
      origin: "https://aar.example.com",
      pairing: {
        userCode: "ABCD-EFGH",
        verificationUri: "https://aar.example.com/#pair",
        expiresAt: new Date(Date.now() + 1000).toISOString(),
        interval: 5,
      },
    };
    const routers = setMultiRecovery(pairing, {
      ...pairing,
      id: "personal-connection",
      origin: "https://personal.example.com",
      label: "Personal",
    });
    let settlePairing!: (status: AgentAuthRouterStatus) => void;
    const result = new Promise<AgentAuthRouterStatus>((resolve) => {
      settlePairing = resolve;
    });
    fixture.api.routerConnectionPairing.mockReturnValue(result);
    render(<AgentAuthRouterSettings />);
    await act(async () => {});
    const card = within(screen.getByRole("region", { name: "Work" }));
    expect(card.getByText("ABCD-EFGH")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(fixture.api.routerConnectionPairing.mock.calls).toEqual([
      ["work-connection"],
      ["personal-connection"],
    ]);
    expect(card.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(
      card.getByRole("textbox", { name: english.routerHostedUrl }),
    ).toHaveProperty("readOnly", true);
    await act(async () => {
      routers.splice(0);
      settlePairing({
        state: "disconnected",
        routerId: null,
        pairingExpired: true,
      });
    });
    expect(screen.queryByRole("region", { name: "Work" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Personal" })).toBeNull();
    expect(
      screen.getAllByText(english.routerHostedPairingDropped),
    ).toHaveLength(2);
    expect(screen.getByText("Work")).toBeTruthy();
    expect(screen.getByText("Personal")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("offers retry on a failed initial multi-router load and shows Add router after recovery", async () => {
  setMultiRecovery();
  fixture.api.routerConnectionsRecovery.mockRejectedValueOnce(
    new Error("Load failed"),
  );
  render(<AgentAuthRouterSettings />);
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Load failed",
  );
  expect(screen.queryByRole("form", { name: "Add router" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("form", { name: "Add router" })).toBeTruthy();
});

it("cancels an optional socket edit and trims the submitted path", async () => {
  setMultiRecovery({ ...recovery, id: "local-connection", label: "Laptop" });
  render(<AgentAuthRouterSettings />);
  const card = within(await screen.findByRole("region", { name: "Laptop" }));
  const change = () =>
    fireEvent.click(card.getByRole("button", { name: "Change socket" }));
  const socket = () =>
    card.getByRole("textbox", { name: english.routerSocket });
  change();
  fireEvent.change(socket(), { target: { value: "/discard.sock" } });
  fireEvent.click(card.getByRole("button", { name: "Cancel" }));
  expect(
    card.queryByRole("textbox", { name: english.routerSocket }),
  ).toBeNull();
  expect(fixture.api.routerConnectLocal).not.toHaveBeenCalled();
  change();
  fireEvent.change(socket(), { target: { value: "  /tmp/router.sock  " } });
  fireEvent.click(card.getByRole("button", { name: "Retry connection" }));
  await waitFor(() =>
    expect(fixture.api.routerConnectLocal).toHaveBeenCalledExactlyOnceWith({
      connectionId: "local-connection",
      socketPath: "/tmp/router.sock",
    }),
  );
});

it("shows renewal and imminent login-expiry warnings on unblocked pool account cards only", async () => {
  fixture.capabilities.push("agent-auth-router-pools");
  const soon = new Date(Date.now() + 36 * 3_600_000).toISOString();
  const later = new Date(Date.now() + 20 * 86_400_000).toISOString();
  fixture.api.routerOverview.mockResolvedValue({
    pools: [],
    accounts: [
      {
        id: "renew-warn",
        provider: "codex",
        enabled: true,
        renewal: "auto",
        freshness: "fresh",
        models: [],
        catalogAt: null,
        quota: null,
        windows: [],
        attemptedAt: null,
        error: null,
        renewalWarning: { state: "login_required", expiresAt: soon },
      },
      {
        id: "login-soon",
        provider: "claude",
        enabled: true,
        renewal: "manual",
        freshness: "fresh",
        models: [],
        catalogAt: null,
        quota: null,
        windows: [],
        attemptedAt: null,
        error: null,
        loginExpiresAt: soon,
      },
      {
        id: "blocked-warn",
        provider: "codex",
        enabled: true,
        renewal: "auto",
        freshness: "fresh",
        models: [],
        catalogAt: null,
        quota: null,
        windows: [],
        attemptedAt: null,
        error: null,
        blocked: "auth-unavailable",
        renewalWarning: { state: "renewal_failed", expiresAt: soon },
      },
      {
        id: "healthy-far",
        provider: "claude",
        enabled: true,
        renewal: "manual",
        freshness: "fresh",
        models: [],
        catalogAt: null,
        quota: null,
        windows: [],
        attemptedAt: null,
        error: null,
        loginExpiresAt: later,
      },
    ],
  });
  render(<AgentAuthRouterSettings />);
  await screen.findByText("renew-warn");

  const card = (id: string) => {
    const article = screen.getByText(id).closest("article");
    expect(article).toBeTruthy();
    return within(article!);
  };
  expect(card("renew-warn").getByRole("status").textContent).toContain(
    "Token renewal failed — sign in again in AAR before",
  );
  expect(card("login-soon").getByRole("status").textContent).toContain(
    "Saved login expires",
  );
  expect(card("blocked-warn").queryByRole("status")).toBeNull();
  expect(
    card("blocked-warn").getByText(english.routerPoolAuthUnavailable),
  ).toBeTruthy();
  expect(card("healthy-far").queryByRole("status")).toBeNull();
});
