// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  CAPABILITY_ID_ENCODING_VERSION,
  encodeCapabilityIds,
  SERVER_CAPABILITIES,
} from "@yep-anywhere/shared";
import {
  canSwitchSessionRouterAccount,
  refreshSessionRouterBinding,
} from "../../lib/sessionRouterAccountSwitch";
import { type ReactNode, useState } from "react";
import type { SessionMetadata } from "../../types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionRouterAccountPane } from "../SessionRouterAccountPane";
import { SessionRouterAccountChip } from "../SessionRouterAccountChip";

const OTHER_POOL = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const NO_EFFORT_POOL = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const OPUS = {
  id: "claude-opus-5-5",
  name: "Opus 5.5",
  supportsEffort: true,
  supportsAdaptiveThinking: true,
  supportedReasoningEfforts: [
    { reasoningEffort: "high", description: "High" },
    { reasoningEffort: "max", description: "Max" },
  ],
};
const NEON = { ...OPUS, id: "gemini-4-neon", name: "Gemini 4 Neon" };
const HAIKU = { ...OPUS, id: "claude-haiku-5-5", name: "Haiku 5.5" };
const POOL = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const { mockSwitch, mockMetadata, mockShowToast, state } = vi.hoisted(() => ({
  mockSwitch: vi.fn(),
  mockMetadata: vi.fn(),
  mockShowToast: vi.fn(),
  state: { multi: false, defaultEmpty: false },
}));

vi.mock("../../api/client", () => ({
  api: {
    switchSessionRouterAccount: mockSwitch,
    getSessionMetadata: mockMetadata,
  },
}));
vi.mock("../../contexts/ToastContext", () => ({
  useToastContext: () => ({ showToast: mockShowToast }),
}));
vi.mock("../../hooks/useRouterDiscovery", () => ({
  useRouterDiscovery: (provider: string, enabled: boolean) => {
    const data = {
      pools: [
        {
          id: POOL,
          name: "Work",
          provider: provider === "antigravity" ? "antigravity" : "claude",
          accountIds: ["a", "b", "c"],
        },
        {
          id: OTHER_POOL,
          name: "Personal",
          provider: provider === "antigravity" ? "antigravity" : "claude",
          accountIds: ["b"],
        },
        ...(provider === "antigravity"
          ? [
              {
                id: NO_EFFORT_POOL,
                name: "No effort",
                provider,
                accountIds: ["c"],
              },
            ]
          : []),
      ],
      accounts: ["a", "b", "c"].map((id) => ({
        id,
        displayName: `Account ${id}`,
        provider: provider === "antigravity" ? "antigravity" : "claude",
        enabled: true,
        models:
          provider === "antigravity"
            ? [{ ...NEON, supportsEffort: id !== "c" }]
            : [id === "c" ? HAIKU : OPUS],
        windows:
          id === "b"
            ? [
                {
                  bucket: "five_hour",
                  scope: "all",
                  remainingPercent: 40,
                  resetsAt: null,
                  windowMinutes: 300,
                },
              ]
            : [],
      })),
    };
    const router = {
      overview: data,
      kind: "local",
      isDefault: true,
      label: "Original router",
    };
    return {
      loaded: enabled,
      error: false,
      failedRouters: [],
      supportsMulti: state.multi,
      routers: !enabled
        ? []
        : state.multi
          ? [
              {
                ...router,
                routerId: "r",
                connectionId: "first",
                overview: state.defaultEmpty ? null : data,
              },
              {
                ...router,
                routerId: "another",
                connectionId: "second",
                label: "Other router",
                isDefault: false,
              },
            ]
          : [{ ...router, routerId: "", connectionId: "" }],
    };
  },
}));
vi.mock("../../hooks/useActingPrincipal", () => ({
  useActingPrincipal: () => ({ principal: { username: null } }),
}));
vi.mock("../../i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("../FilterDropdown", () => ({
  FilterDropdown: ({
    label,
    options,
    selected,
    onChange,
  }: {
    label: string;
    options: Array<{
      value: string;
      label: string;
      description?: string;
      disabled?: boolean;
      meta?: ReactNode;
    }>;
    selected: string[];
    onChange: (selected: string[]) => void;
  }) => (
    <div data-testid={`filter-${label}`}>
      <span data-testid="selected">{selected[0] ?? ""}</span>
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          disabled={option.disabled}
          title={option.description}
          onClick={() => onChange([option.value])}
        >
          {option.label}
          {option.meta}
        </button>
      ))}
    </div>
  ),
}));

const item = (name: string) => screen.getByRole("button", { name });
const dropdown = (label: string) =>
  within(screen.getByTestId(`filter-${label}`));
const chosen = (label: string) =>
  dropdown(label).getByTestId("selected").textContent;
const pick = (label: string, option: string | RegExp) =>
  fireEvent.click(dropdown(label).getByRole("button", { name: option }));
const launch = {
  models: ["claude-opus-5-5", "opus"],
  thinking: { type: "adaptive" as const },
  effort: "high" as const,
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  state.multi = false;
  state.defaultEmpty = false;
});

const binding = {
  id: "binding",
  routerId: "r",
  accountId: "a",
  provider: "claude" as const,
  poolId: POOL,
  poolName: "Work",
  accountDisplayName: "Account a",
};

describe("Session router account controls", () => {
  it("stages pool/account changes until Apply and prevents incomplete or duplicate switches", async () => {
    let finish!: (value: { routerBinding: null }) => void;
    mockSwitch.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const onSwitched = vi.fn();
    render(
      <SessionRouterAccountPane
        sessionId="s"
        binding={binding}
        provider="claude"
        launch={launch}
        canSwitch
        onSwitched={onSwitched}
        onSwitchFailed={vi.fn()}
      />,
    );
    const apply = item("sessionAccountApply") as HTMLButtonElement;
    expect(chosen("routerAccount")).toBe("a");
    expect(apply.disabled).toBe(true);
    pick("sessionAccountPool", "Personal");
    expect(chosen("routerAccount")).toBe("");
    expect(apply.disabled).toBe(true);
    pick("routerAccount", /^Account b/);
    expect(apply.disabled).toBe(false);
    expect(mockSwitch).not.toHaveBeenCalled();
    fireEvent.click(apply);
    fireEvent.click(apply);
    expect(mockSwitch).toHaveBeenCalledTimes(1);
    // Every choice locks while applying.
    expect(
      dropdown("sessionAccountPool")
        .getAllByRole("button")
        .every((b) => (b as HTMLButtonElement).disabled),
    ).toBe(true);
    expect(mockSwitch).toHaveBeenCalledWith("s", {
      routerPoolId: OTHER_POOL,
      routerAccountId: "b",
    });
    finish({ routerBinding: null });
    await waitFor(() => expect(onSwitched).toHaveBeenCalledTimes(1));
  });

  it("shows each account's quota and refuses accounts that cannot serve the session's model and effort", () => {
    const view = render(
      <SessionRouterAccountPane
        sessionId="s"
        binding={binding}
        provider="claude"
        launch={launch}
        canSwitch
        onSwitched={vi.fn()}
        onSwitchFailed={vi.fn()}
      />,
    );
    const rows = () =>
      dropdown("routerAccount")
        .getAllByRole("button")
        .map((b) => [
          b.textContent,
          b.title,
          (b as HTMLButtonElement).disabled,
        ]);
    expect(rows()).toEqual([
      ["Account arouterQuotaNotObserved", "sessionAccountCurrentOption", false],
      ["Account brouterQuotaLineNoReset", "", false],
      ["Account crouterQuotaNotObserved", "routerReasonModelUnavailable", true],
    ]);
    expect(
      dropdown("sessionAccountPool").getByRole("button", { name: "Work" })
        .title,
    ).toBe("routerPoolCompatibleAccounts · routerPoolBestRemaining");
    // An effort the catalog lacks rules out every account, and the pool.
    view.rerender(
      <SessionRouterAccountPane
        sessionId="s"
        binding={binding}
        provider="claude"
        launch={{ ...launch, effort: "low" }}
        canSwitch
        onSwitched={vi.fn()}
        onSwitchFailed={vi.fn()}
      />,
    );
    expect(rows().map((row) => row[2])).toEqual([true, true, true]);
    expect(
      (
        dropdown("sessionAccountPool").getByRole("button", {
          name: "Personal",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("keeps a refused selection for retry and can explicitly apply direct login", async () => {
    mockSwitch.mockRejectedValueOnce(new Error("account exhausted"));
    const onSwitched = vi.fn();
    render(
      <SessionRouterAccountPane
        sessionId="s"
        binding={binding}
        provider="claude"
        launch={launch}
        canSwitch
        onSwitched={onSwitched}
        onSwitchFailed={vi.fn()}
      />,
    );
    pick("routerAccount", /^Account b/);
    fireEvent.click(item("sessionAccountApply"));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith("routerSwitchFailed", "error"),
    );
    expect(onSwitched).not.toHaveBeenCalled();
    expect(chosen("routerAccount")).toBe("b");
    mockSwitch.mockResolvedValue({ routerBinding: null });
    pick("sessionAccountPool", "sessionAccountDirectLogin");
    expect(screen.queryByTestId("filter-routerAccount")).toBeNull();
    expect(mockSwitch).toHaveBeenCalledTimes(1);
    fireEvent.click(item("sessionAccountApply"));
    await waitFor(() => expect(onSwitched).toHaveBeenCalledTimes(1));
    expect(mockSwitch).toHaveBeenLastCalledWith("s", null);
  });

  it("can leave a legacy router binding without a pool for direct login", async () => {
    mockSwitch.mockResolvedValue({ routerBinding: null });
    const onSwitched = vi.fn();
    render(
      <SessionRouterAccountPane
        sessionId="s"
        binding={{ ...binding, poolId: undefined, poolName: undefined }}
        provider="claude"
        launch={launch}
        canSwitch
        onSwitched={onSwitched}
        onSwitchFailed={vi.fn()}
      />,
    );
    expect(chosen("sessionAccountPool")).toBe("unpooled");
    expect((item("sessionAccountApply") as HTMLButtonElement).disabled).toBe(
      true,
    );
    pick("sessionAccountPool", "sessionAccountDirectLogin");
    fireEvent.click(item("sessionAccountApply"));
    await waitFor(() => expect(onSwitched).toHaveBeenCalledTimes(1));
    expect(mockSwitch).toHaveBeenCalledWith("s", null);
  });

  it("offers only router accounts for a routed Antigravity session", async () => {
    mockSwitch.mockResolvedValue({ routerBinding: { accountId: "b" } });
    const onSwitched = vi.fn();
    render(
      <SessionRouterAccountPane
        sessionId="agy"
        binding={{ ...binding, provider: "antigravity" }}
        provider="antigravity"
        launch={{ ...launch, models: ["gemini-4-neon-high"], effort: null }}
        canSwitch
        onSwitched={onSwitched}
        onSwitchFailed={vi.fn()}
      />,
    );
    expect(screen.queryByText("sessionAccountDirectLogin")).toBeNull();
    expect(chosen("routerAccount")).toBe("a");
    const incompatible = screen.getByRole("button", { name: /^Account c/ });
    expect(incompatible.hasAttribute("disabled")).toBe(true);
    expect(incompatible.title).toBe("routerReasonEffortUnsupported");
    const incompatiblePool = dropdown("sessionAccountPool").getByRole(
      "button",
      {
        name: "No effort",
      },
    );
    expect(incompatiblePool.hasAttribute("disabled")).toBe(true);
    expect(incompatiblePool.title).toBe("routerReasonNoAccountSupportsEffort");
    pick("sessionAccountPool", "Personal");
    expect(item("sessionAccountApply").hasAttribute("disabled")).toBe(true);
    pick("routerAccount", /^Account b/);
    fireEvent.click(item("sessionAccountApply"));
    expect(mockSwitch).toHaveBeenCalledExactlyOnceWith("agy", {
      routerPoolId: OTHER_POOL,
      routerAccountId: "b",
    });
    await waitFor(() => expect(onSwitched).toHaveBeenCalledTimes(1));
  });

  it.each([
    {
      target: "another account",
      choose: () => pick("routerAccount", /^Account b/),
      saved: { ...binding, id: "new-binding", accountId: "b" },
      shown: { pool: POOL, account: "b" },
    },
    {
      target: "Direct",
      choose: () => pick("sessionAccountPool", "sessionAccountDirectLogin"),
      saved: undefined,
      shown: { pool: "", account: undefined },
    },
  ])(
    "shows the saved binding and keeps the error when a switch to $target cannot stop the old process",
    async ({ choose, saved, shown }) => {
      mockSwitch.mockRejectedValue(
        Object.assign(new Error("the old provider process did not stop"), {
          status: 409,
        }),
      );
      mockMetadata.mockResolvedValue({ session: { routerBinding: saved } });
      const onSwitched = vi.fn();
      function Session() {
        const [session, setSession] = useState<SessionMetadata | null>({
          id: "s",
          routerBinding: binding,
        } as SessionMetadata);
        return (
          <SessionRouterAccountPane
            sessionId="s"
            binding={session?.routerBinding}
            provider="claude"
            launch={launch}
            canSwitch
            onSwitched={onSwitched}
            onSwitchFailed={() =>
              void refreshSessionRouterBinding("p", "s", setSession)
            }
          />
        );
      }
      render(<Session />);
      choose();
      const apply = item("sessionAccountApply") as HTMLButtonElement;
      fireEvent.click(apply);
      await waitFor(() => expect(mockMetadata).toHaveBeenCalledWith("p", "s"));
      // The choice is now the saved binding, so there is nothing to apply.
      await waitFor(() => expect(apply.disabled).toBe(true));
      expect(chosen("sessionAccountPool")).toBe(shown.pool);
      if (shown.account) expect(chosen("routerAccount")).toBe(shown.account);
      expect(screen.getByText("routerSwitchFailed")).toBeTruthy();
      expect(mockShowToast).toHaveBeenCalledWith("routerSwitchFailed", "error");
      // The success path reloads the page, which would discard the error.
      expect(onSwitched).not.toHaveBeenCalled();
    },
  );

  it("keeps the routed Antigravity binding read-only without the switch capability", () => {
    render(
      <SessionRouterAccountPane
        sessionId="agy"
        binding={{ ...binding, provider: "antigravity" }}
        provider="antigravity"
        launch={{ models: ["gemini-4-neon"] }}
        canSwitch={false}
        onSwitched={vi.fn()}
        onSwitchFailed={vi.fn()}
      />,
    );
    expect(screen.getByText("sessionAccountCurrent")).toBeTruthy();
    expect(screen.getByText("sessionAccountReadOnly")).toBeTruthy();
    expect(screen.queryByTestId("filter-sessionAccountPool")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    ["antigravity", true, true, true],
    ["antigravity", true, false, false],
    ["antigravity", false, true, false],
    ["claude", true, false, true],
    ["claude", false, false, true],
    ["codex", true, false, true],
    ["codex", false, false, true],
  ] as const)(
    "gates %s switching with routed=%s and capability 166=%s",
    (provider, routed, antigravitySwitch, expected) => {
      const version = {
        capabilityEncoding: CAPABILITY_ID_ENCODING_VERSION,
        capabilityBits: encodeCapabilityIds([
          SERVER_CAPABILITIES.agentAuthRouterSessionSwitch.id,
          ...(antigravitySwitch
            ? [SERVER_CAPABILITIES.agentAuthRouterAntigravitySessionSwitch.id]
            : []),
        ]),
      };
      expect(
        canSwitchSessionRouterAccount(version, provider, {
          routerBinding: routed ? { ...binding, provider } : undefined,
        }),
      ).toBe(expected);
    },
  );

  it("offers Direct whenever a pool on any connected router serves the provider", async () => {
    state.multi = true;
    state.defaultEmpty = true;
    const { rerender } = render(
      <SessionRouterAccountChip
        binding={undefined}
        provider="codex"
        canSwitch
        onDetails={() => {}}
      />,
    );
    // The connected router's only pool is Claude's.
    expect(screen.queryByRole("button")).toBeNull();
    rerender(
      <SessionRouterAccountChip
        binding={undefined}
        provider="claude"
        canSwitch
        onDetails={() => {}}
      />,
    );
    expect((await screen.findByRole("button")).getAttribute("aria-label")).toBe(
      "routerSwitchDirectTitle",
    );
  });

  it("opens the shared account tab without a dropdown", () => {
    const onDetails = vi.fn();
    render(
      <SessionRouterAccountChip
        binding={binding}
        provider="claude"
        canSwitch={false}
        onDetails={onDetails}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(onDetails).toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

it("applies a cross-router switch even when both pool and account ids match", async () => {
  state.multi = true;
  mockSwitch.mockResolvedValue({ routerBinding: null });
  const onSwitched = vi.fn();
  render(
    <SessionRouterAccountPane
      sessionId="s"
      binding={binding}
      provider="claude"
      launch={launch}
      canSwitch
      onSwitched={onSwitched}
      onSwitchFailed={vi.fn()}
    />,
  );
  const apply = item("sessionAccountApply");
  expect(apply).toHaveProperty("disabled", true);
  const sameNamedPools = dropdown("sessionAccountPool").getAllByRole("button", {
    name: "Work",
  });
  fireEvent.click(sameNamedPools[1]!);
  pick("routerAccount", /^Account a/);
  expect(apply).toHaveProperty("disabled", false);
  fireEvent.click(apply);
  await waitFor(() => expect(onSwitched).toHaveBeenCalledOnce());
  expect(mockSwitch).toHaveBeenCalledWith("s", {
    routerId: "another",
    routerPoolId: POOL,
    routerAccountId: "a",
  });
});
