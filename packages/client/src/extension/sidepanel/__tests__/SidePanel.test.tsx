import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { IssueItem } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import type { SavedHost } from "../../../lib/hostStorage";
import type { IssueLookup, SlackChannelLookup } from "../../lookup";
import {
  DEFAULT_EXTENSION_SETTINGS,
  type ExtensionSettings,
} from "../../settings";
import type { CurrentTab } from "../useCurrentTab";

const HOST = {
  id: "host-1",
  displayName: "Home",
  mode: "relay",
  relayUsername: "kyle",
  relayUrl: "wss://relay.example",
} as SavedHost;

const state = vi.hoisted(() => ({
  tab: { clicked: false } as CurrentTab,
  settings: {} as ExtensionSettings,
  settingsLoad: null as Promise<ExtensionSettings> | null,
}));

const lookup = vi.hoisted(() => ({
  lookupIssue: vi.fn(),
  lookupSlackChannel: vi.fn(),
}));

vi.mock("../useCurrentTab", () => ({ useCurrentTab: () => state.tab }));
vi.mock("../SiteAccess", () => ({ SiteAccess: () => null }));
vi.mock("../../appTab", () => ({
  focusOrOpenApp: vi.fn(),
  openComposeWindow: vi.fn(),
  openInApp: vi.fn(),
}));
vi.mock("../../../lib/hostStorage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/hostStorage")>()),
  loadSavedHosts: () => ({ hosts: [HOST] }),
}));
vi.mock("../../settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../settings")>()),
  loadExtensionSettings: () =>
    state.settingsLoad ?? Promise.resolve(state.settings),
  subscribeExtensionSettings: () => () => {},
}));
vi.mock("../../lookup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lookup")>()),
  lookupIssue: lookup.lookupIssue,
  lookupSlackChannel: lookup.lookupSlackChannel,
}));

const { SidePanel } = await import("../SidePanel");

const CHANNEL_URL = "https://app.slack.com/client/T0CAVTZ936Y/C0CKCMMEU69";
const THREAD_URL =
  "https://acme.slack.com/archives/C0CKCMMEU69/p1795757632725849";
const REPLY_URL =
  "https://acme.slack.com/archives/C0CKCMMEU69/p1795773552435189?thread_ts=1795757632.725849&cid=C0CKCMMEU69";

function thread(sessionCount: number): IssueItem {
  return {
    id: "slack:acme.slack.com:C0CKCMMEU69:1795757632.725849",
    key: "C0CKCMMEU69/1795757632.725849",
    title: null,
    url: THREAD_URL,
    provider: "slack",
    kind: "thread",
    sessionCount,
    unresolved: false,
  };
}

function issueLookup(url: string): IssueLookup {
  return {
    reference: {
      key: "C0CKCMMEU69/1795757632.725849",
      identity: "slack:acme.slack.com:C0CKCMMEU69:1795757632.725849",
      url,
      provider: "slack",
      kind: "thread",
    },
    item: thread(1),
    hosts: [{ host: HOST, status: "ok" }],
    sessions: [
      {
        host: HOST,
        sessionId: "s-1",
        projectId: "p-1",
        title: "Rebrand follow-up",
        state: "idle",
      },
    ],
  };
}

async function renderPanel() {
  render(
    <I18nProvider>
      <SidePanel />
    </I18nProvider>,
  );
  // Settings load asynchronously; let the first lookup settle.
  await act(async () => {});
}

beforeEach(() => {
  state.settingsLoad = null;
  state.tab = { tabId: 1, url: "https://example.com/", clicked: false };
  state.settings = { ...DEFAULT_EXTENSION_SETTINGS, panelFallback: "none" };
  lookup.lookupIssue.mockImplementation(async (url: string) =>
    issueLookup(url),
  );
  lookup.lookupSlackChannel.mockResolvedValue({
    channel: { team: "T0CAVTZ936Y", channel: "C0CKCMMEU69" },
    hosts: [{ host: HOST, status: "ok" }],
    threads: [thread(2)],
  } satisfies SlackChannelLookup);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("side panel link lookup", () => {
  it("keeps every typed character and looks up only on Enter", async () => {
    await renderPanel();
    const field = screen.getByLabelText("Look up a link") as HTMLInputElement;
    field.focus();
    let typed = "";
    for (const character of REPLY_URL) {
      typed += character;
      fireEvent.change(field, { target: { value: typed } });
      expect(field.value).toBe(typed);
    }
    expect(document.activeElement).toBe(field);
    expect(lookup.lookupIssue).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Look up" }));
    });
    expect(lookup.lookupIssue).toHaveBeenCalledWith(
      REPLY_URL,
      [HOST],
      expect.anything(),
    );
    expect(field.value).toBe("");
    expect(
      await screen.findByRole("list", {
        name: "Sessions mentioning C0CKCMMEU69/1795757632.725849",
      }),
    ).toBeTruthy();

    // Returning to the tab drops the pasted link.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Back to this tab" }));
    });
    expect(
      screen.queryByRole("list", {
        name: "Sessions mentioning C0CKCMMEU69/1795757632.725849",
      }),
    ).toBeNull();
    expect(screen.getByText("No issue or PR on this page.")).toBeTruthy();
  });

  it("looks up a pasted link at once and rejects other text", async () => {
    await renderPanel();
    const field = screen.getByLabelText("Look up a link") as HTMLInputElement;
    await act(async () => {
      fireEvent.paste(field, {
        clipboardData: { getData: () => "not a link" },
      });
    });
    expect(lookup.lookupIssue).not.toHaveBeenCalled();
    expect(field.value).toBe("not a link");
    expect(field.getAttribute("aria-invalid")).toBe("true");

    // Pasting over the selected invalid text replaces it and looks it up.
    field.setSelectionRange(0, field.value.length);
    await act(async () => {
      fireEvent.paste(field, { clipboardData: { getData: () => REPLY_URL } });
    });
    expect(lookup.lookupIssue).toHaveBeenCalledWith(
      REPLY_URL,
      [HOST],
      expect.anything(),
    );
  });

  it("lists a Slack channel's threads from the tab and opens one", async () => {
    state.tab = { tabId: 1, url: CHANNEL_URL, clicked: false };
    await renderPanel();
    expect(lookup.lookupSlackChannel).toHaveBeenCalledWith(
      { team: "T0CAVTZ936Y", channel: "C0CKCMMEU69" },
      [HOST],
      expect.anything(),
    );
    const list = await screen.findByRole("list", {
      name: "Threads in C0CKCMMEU69 mentioned in sessions",
    });
    expect(
      screen.getByText("Sessions mention 1 thread in this channel."),
    ).toBeTruthy();
    await act(async () => {
      fireEvent.click(
        within(list).getByRole("button", {
          name: "Show sessions mentioning C0CKCMMEU69/1795757632.725849",
        }),
      );
    });
    expect(lookup.lookupIssue).toHaveBeenCalledWith(
      THREAD_URL,
      [HOST],
      expect.anything(),
    );
  });

  it("asks before sending a channel the allowlist does not name", async () => {
    state.tab = { tabId: 1, url: CHANNEL_URL, clicked: false };
    state.settings = { ...state.settings, lookupAllowlist: ["TF"] };
    await renderPanel();
    expect(lookup.lookupSlackChannel).not.toHaveBeenCalled();
    expect(screen.getByText("Automatic lookup is off.")).toBeTruthy();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Look up this page" }),
      );
    });
    expect(lookup.lookupSlackChannel).toHaveBeenCalledTimes(1);

    cleanup();
    state.settings = { ...state.settings, lookupAllowlist: ["slack:*"] };
    await renderPanel();
    expect(lookup.lookupSlackChannel).toHaveBeenCalledTimes(2);
  });

  it("sends nothing, even for a clicked page, until settings load", async () => {
    state.tab = { tabId: 1, url: CHANNEL_URL, clicked: true };
    let load!: (settings: ExtensionSettings) => void;
    state.settingsLoad = new Promise((resolve) => (load = resolve));
    await renderPanel();
    expect(lookup.lookupSlackChannel).not.toHaveBeenCalled();
    expect(screen.queryByText("Automatic lookup is off.")).toBeNull();
    await act(async () => load({ ...state.settings, automaticLookup: false }));
    // The click itself asked for this page, so it is looked up once known.
    expect(lookup.lookupSlackChannel).toHaveBeenCalledTimes(1);
  });
});
