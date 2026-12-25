import type {
  Locator,
  Page,
  WebSocket as PlaywrightWebSocket,
} from "@playwright/test";
import { e2ePaths, expect, test } from "./fixtures.js";
import {
  type MultiHostRelayHarness,
  type MultiHostRelayTarget,
  relaySiblingUrl,
  startMultiHostRelayHarness,
  withholdRelayMuxCapability,
} from "./support/multi-host-relay-harness.js";
import {
  MULTI_HOST_APPROVAL_DONE,
  MULTI_HOST_APPROVAL_SCENARIO,
  MULTI_HOST_REPLY,
  MULTI_HOST_STREAM_SCENARIO,
} from "./support/multi-host-scenarios.js";
import {
  startTypingDiagnostics,
  typingAckLimitMs,
} from "./support/typing-diagnostics.js";
import { recordUiCapture } from "./support/ui-capture.js";

/**
 * Experimental multi-host workspace (docs/tactical/203, Slice 4) against
 * three real YA servers behind the real relay, driven in real Chromium.
 */

const HOST_ICONS = ["💻", "🖥️", "🍓"] as const;
const DESKTOP = { width: 1000, height: 600 };
const PHONE = { width: 375, height: 812 };
// Functional steps run above the 1100 px breakpoint, where the sidebar is
// docked; captures switch to the review sizes.
const WORKSPACE = { width: 1280, height: 800 };
const ENABLED_KEY = "yep-anywhere-multi-host-workspace-enabled";

let harness: MultiHostRelayHarness | null = null;

function requireHarness(): MultiHostRelayHarness {
  if (!harness) throw new Error("Multi-host harness did not start");
  return harness;
}

function requireHosts(): [
  MultiHostRelayTarget,
  MultiHostRelayTarget,
  MultiHostRelayTarget,
] {
  const [alpha, beta, gamma] = requireHarness().hosts;
  if (!alpha || !beta || !gamma) throw new Error("Three hosts are required");
  return [alpha, beta, gamma];
}

/** Saves all three hosts with genuine SRP sessions; returns their ids. */
async function provisionHosts(
  page: Page,
  remoteClientURL: string,
  options: { enableWorkspace?: boolean } = {},
): Promise<Map<string, string>> {
  const current = requireHarness();
  await page.goto(remoteClientURL);
  const ids = await page.evaluate(
    async ({ inputs, enabledKey, enable }) => {
      localStorage.clear();
      sessionStorage.clear();
      const modulePath = "/src/lib/e2e/multiHostSessionProvisioning.ts";
      const { provisionRelayHostSession } = await import(
        /* @vite-ignore */ modulePath
      );
      const saved: Array<[string, string]> = [];
      // Saved-host order is the workspace's host order.
      for (const input of inputs) {
        const host = await provisionRelayHostSession(input);
        saved.push([input.username, host.id]);
      }
      if (enable) localStorage.setItem(enabledKey, "true");
      return saved;
    },
    {
      inputs: current.hosts.map((host) => ({
        displayName: host.displayName,
        password: host.password,
        relayUrl: current.relayUrl,
        username: host.username,
      })),
      enabledKey: ENABLED_KEY,
      enable: options.enableWorkspace ?? false,
    },
  );
  await current.waitForWaitingHosts();
  return new Map(ids);
}

function hostId(ids: Map<string, string>, host: MultiHostRelayTarget): string {
  const id = ids.get(host.username);
  if (!id) throw new Error(`No saved host id for ${host.displayName}`);
  return id;
}

/** Records every relay socket the page opens from now on. */
function observeRelaySockets(page: Page): PlaywrightWebSocket[] {
  const { relayUrl } = requireHarness();
  const muxUrl = relaySiblingUrl(relayUrl, "mux");
  const sockets: PlaywrightWebSocket[] = [];
  page.on("websocket", (socket) => {
    if (socket.url() === relayUrl || socket.url() === muxUrl) {
      sockets.push(socket);
    }
  });
  return sockets;
}

function relayPath(host: MultiHostRelayTarget, path: string): string {
  return `/-/relay/${host.username}${path}`;
}

function hostChip(page: Page, id: string): Locator {
  return page.locator(`[data-host-chip="${id}"]`);
}

async function expectChipsConnected(
  page: Page,
  hosts: readonly MultiHostRelayTarget[],
  ids: Map<string, string>,
): Promise<void> {
  for (const host of hosts) {
    await expect(
      hostChip(page, hostId(ids, host)).locator("[data-host-status]"),
    ).toHaveAttribute("data-host-status", "connected", { timeout: 30_000 });
  }
}

async function captureBoth(page: Page, name: string): Promise<void> {
  if (!process.env.YEP_E2E_UI_CAPTURE_DIR) return;
  for (const [suffix, viewport] of [
    ["desktop", DESKTOP],
    ["phone", PHONE],
  ] as const) {
    await page.setViewportSize(viewport);
    // Keep a hover left by the wider functional layout out of the shot.
    await page.mouse.move(viewport.width - 1, viewport.height - 1);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await recordUiCapture(page, `${name}-${suffix}`, viewport);
  }
  await page.setViewportSize(WORKSPACE);
}

test.describe.configure({ mode: "serial", timeout: 90_000 });
test.use({ viewport: WORKSPACE });

test.beforeAll(
  "start three relay hosts with markers and synthetic turns",
  async ({ relayWsURL }, info) => {
    // Same three-server startup budget as multi-host-secure-coexistence
    // (gaps/multi-host-e2e-setup-timeout.md), plus three settings writes.
    info.setTimeout(45_000);
    harness = await startMultiHostRelayHarness({
      relayUrl: relayWsURL,
      testRoot: e2ePaths.tempDir,
      hostIcons: HOST_ICONS,
      syntheticTurns: true,
    });
  },
);

test.afterAll(async () => {
  await harness?.stop();
});

test("stays off by default; enabling carries every host over one /mux socket", async ({
  page,
  remoteClientURL,
}) => {
  const hosts = requireHosts();
  const [alpha] = hosts;
  const ids = await provisionHosts(page, remoteClientURL);

  // Off: the merged Inbox is not routed and Switch Host stays.
  await page.goto(`${remoteClientURL}/-/inbox`);
  await expect(page).not.toHaveURL(/\/-\/inbox/);
  await page.goto(`${remoteClientURL}${relayPath(alpha, "/projects")}`);
  await expect(page.locator("[data-sidebar-switch-host]")).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.locator("[data-multi-host-sidebar-control]")).toHaveCount(
    0,
  );
  await expect(page.locator("[data-host-scope-trigger]")).toHaveCount(0);

  await page.goto(
    `${remoteClientURL}${relayPath(alpha, "/settings/development")}`,
  );
  const workspaceSwitch = page.getByRole("switch", {
    name: "Multi-Host Workspace (Experimental)",
  });
  await expect(workspaceSwitch).not.toBeChecked();
  await workspaceSwitch.click();
  await expect(workspaceSwitch).toBeChecked();
  // Settings gains the host selector at once.
  await expect(page.locator("[data-host-scope-trigger]")).toBeVisible();

  // A fresh document proves the pool's own transport: one relay socket.
  // Unload the settings document first so its in-flight mux discovery cannot
  // open a socket after observation begins and before /-/inbox commits.
  await page.goto("about:blank");
  const sockets = observeRelaySockets(page);
  await page.goto(`${remoteClientURL}/-/inbox`);
  await expect(page).toHaveURL(/\/-\/inbox$/);
  await expectChipsConnected(page, hosts, ids);
  for (const [index, host] of hosts.entries()) {
    await expect(hostChip(page, hostId(ids, host))).toContainText(
      HOST_ICONS[index] ?? "",
    );
  }
  await expect(page.locator("[data-sidebar-switch-host]")).toHaveCount(0);
  // The merged page names no single host in its header.
  await expect(
    page
      .locator("[data-session-header]")
      .getByRole("img", { name: /^Current host marker/ }),
  ).toHaveCount(0);
  await expect(page.getByTestId("multi-host-sidebar-count")).toHaveText("3/3");
  await expect(page.locator("[data-multi-host-sidebar-control]")).toContainText(
    HOST_ICONS.join(""),
  );
  expect(sockets.map((socket) => socket.url())).toEqual([
    relaySiblingUrl(requireHarness().relayUrl, "mux"),
  ]);
});

test("falls back to one /ws socket per host when the relay lacks client-mux-v1", async ({
  page,
  remoteClientURL,
}) => {
  const current = requireHarness();
  const hosts = requireHosts();
  const ids = await provisionHosts(page, remoteClientURL, {
    enableWorkspace: true,
  });
  await withholdRelayMuxCapability(page, current.relayUrl);
  const sockets = observeRelaySockets(page);
  await page.goto(`${remoteClientURL}/-/inbox`);
  await expectChipsConnected(page, hosts, ids);
  for (const [index, host] of hosts.entries()) {
    await expect(hostChip(page, hostId(ids, host))).toContainText(
      HOST_ICONS[index] ?? "",
    );
  }
  await expect
    .poll(() => sockets.map((socket) => socket.url()))
    .toEqual(hosts.map(() => current.relayUrl));
  await page.getByRole("button", { name: "Active hosts…" }).first().click();
  const dialog = page.getByTestId("active-hosts-dialog");
  await expect(dialog.getByTestId("active-hosts-mux-usage")).toContainText(
    "0 / 5 mux",
  );
  await expect(dialog.getByTestId("active-hosts-mux-usage")).toContainText(
    "extra /ws connections in use: 3",
  );
});

const TYPING_KEY_GAP_MS = 40;

interface TypingSample {
  value: string;
  /** The key event's time on the page clock (`performance.now()`). */
  keyAt: number;
  delay: number;
  retained: boolean;
}

interface TypingResult {
  delays: number[];
  /** First key event and last acknowledgement, on the page clock. */
  startedAt: number;
  endedAt: number;
}

/**
 * Types `text` one native key at a time and returns each prefix's latency
 * from the key event to a retained value two frames later.
 */
async function typeMeasured(
  page: Page,
  field: Locator,
  text: string,
  testInfo: import("@playwright/test").TestInfo,
  name: string,
): Promise<TypingResult> {
  await field.focus();
  await page.evaluate(() => document.fonts.ready);
  const attachDiagnostics = await startTypingDiagnostics(field);
  await field.evaluate((element) => {
    const input = element as HTMLTextAreaElement;
    const state = window as unknown as {
      typingSamples: TypingSample[];
      typingField: HTMLTextAreaElement;
    };
    state.typingField = input;
    state.typingSamples = [];
    let keyStart = 0;
    input.addEventListener("keydown", (event) => {
      keyStart = event.timeStamp;
    });
    input.addEventListener("input", () => {
      const start = keyStart;
      const value = input.value;
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          state.typingSamples.push({
            value,
            keyAt: start,
            delay: performance.now() - start,
            retained: input.isConnected && input.value.startsWith(value),
          });
        }),
      );
    });
  });
  // Native keys at a brisk human pace, so the measured window overlaps the
  // concurrent updates it is meant to be measured under.
  await page.keyboard.type(text, { delay: TYPING_KEY_GAP_MS });
  await expect(field).toHaveValue(text);
  await expect(field).toBeFocused();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { typingSamples: TypingSample[] }).typingSamples
            .length,
      ),
    )
    .toBe(text.length);
  const { samples, sameField } = await field.evaluate((element) => {
    const state = window as unknown as {
      typingSamples: TypingSample[];
      typingField: HTMLTextAreaElement;
    };
    return {
      samples: state.typingSamples,
      sameField: state.typingField === element,
    };
  });
  const delays = samples.map((sample) => sample.delay);
  const maxMs = Math.max(...delays);
  await attachDiagnostics(testInfo, name, samples, maxMs);
  expect(sameField, "input identity").toBe(true);
  expect(samples.map((sample) => sample.value)).toEqual(
    [...text].map((_, index) => text.slice(0, index + 1)),
  );
  expect(samples.every((sample) => sample.retained)).toBe(true);
  expect(maxMs, JSON.stringify(delays)).toBeLessThan(typingAckLimitMs());
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last) throw new Error("No typing samples were recorded");
  return {
    delays,
    startedAt: first.keyAt,
    endedAt: last.keyAt + last.delay,
  };
}

/**
 * Records, on the page clock, each live activity event the page receives
 * from `host` through its own source (its relay circuit).
 */
async function recordHostActivity(
  page: Page,
  host: MultiHostRelayTarget,
): Promise<void> {
  await page.evaluate(async (relayUsername) => {
    const busPath = "/src/lib/activityBus.ts";
    const identityPath = "/src/lib/sourceIdentity.ts";
    const storagePath = "/src/lib/hostStorage.ts";
    const [
      { activityBus },
      { resolveSourceKeyForSavedHost },
      { loadSavedHosts },
    ]: [
      typeof import("../src/lib/activityBus"),
      typeof import("../src/lib/sourceIdentity"),
      typeof import("../src/lib/hostStorage"),
    ] = await Promise.all([
      import(/* @vite-ignore */ busPath),
      import(/* @vite-ignore */ identityPath),
      import(/* @vite-ignore */ storagePath),
    ]);
    const saved = loadSavedHosts().hosts.find(
      (candidate) => candidate.relayUsername === relayUsername,
    );
    if (!saved) throw new Error(`No saved host ${relayUsername}`);
    const sourceKey = resolveSourceKeyForSavedHost(saved);
    const state = window as unknown as { hostActivity: number[] };
    state.hostActivity = [];
    for (const eventType of [
      "file-change",
      "session-updated",
      "session-status-changed",
      "process-state-changed",
    ] as const) {
      activityBus.onSource(sourceKey, eventType, () => {
        state.hostActivity.push(performance.now());
      });
    }
  }, host.username);
}

function hostActivityTimes(page: Page): Promise<number[]> {
  return page.evaluate(
    () => (window as unknown as { hostActivity: number[] }).hostActivity,
  );
}

/** Gives each host a just-finished turn, so its session has an Inbox row. */
async function startReplyTurns(
  hosts: readonly MultiHostRelayTarget[],
): Promise<void> {
  const current = requireHarness();
  await Promise.all(
    hosts.map((host) =>
      current.startTurn(host, `Check in on ${host.username}`),
    ),
  );
}

/** Done lives in the dialog footer, outside its `active-hosts-dialog` body. */
async function closeActiveHostsDialog(page: Page): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "Active hosts" });
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toHaveCount(0);
}

function inboxSection(page: Page, section: string): Locator {
  return page.locator(`[data-multi-host-section="${section}"]`);
}

function inboxRow(scope: Locator, id: string): Locator {
  return scope.locator(`[data-multi-host-row][data-host-id="${id}"]`);
}

/** Client-side navigation through the docked sidebar's Inbox item. */
async function openInboxFromSidebar(page: Page): Promise<Locator> {
  const inboxLink = page.locator(
    '[data-sidebar] a[data-sidebar-nav-item][href="/-/inbox"]',
  );
  await inboxLink.click();
  await expect(page).toHaveURL(/\/-\/inbox$/);
  return inboxLink;
}

test("runs live turns on every host and approves one over the warm connection", async ({
  page,
  remoteClientURL,
}, testInfo) => {
  const current = requireHarness();
  const hosts = requireHosts();
  const [alpha, beta, gamma] = hosts;
  const ids = await provisionHosts(page, remoteClientURL, {
    enableWorkspace: true,
  });
  const sockets = observeRelaySockets(page);
  await page.goto(`${remoteClientURL}${relayPath(alpha, "/new-session")}`);

  const hostField = page.locator("[data-new-session-host-field]");
  const projectChooser = page.locator("[data-new-session-project-chooser]");
  await expect(hostField).toBeVisible({ timeout: 30_000 });
  await expect(projectChooser).toBeVisible();
  await expect(hostField.locator("[data-host-scope-trigger]")).toHaveAttribute(
    "data-host-scope-trigger",
    hostId(ids, alpha),
  );
  expect(
    await page.evaluate(() => {
      const host = document.querySelector("[data-new-session-host-field]");
      const project = document.querySelector(
        "[data-new-session-project-chooser]",
      );
      return !!(
        host &&
        project &&
        host.compareDocumentPosition(project) & Node.DOCUMENT_POSITION_FOLLOWING
      );
    }),
    "Host precedes Project",
  ).toBe(true);

  // Gamma's streaming turn appends paced chunks; its live activity reaches
  // this page over the relay throughout the measured keystrokes.
  await recordHostActivity(page, gamma);
  await current.startTurn(
    gamma,
    `${MULTI_HOST_STREAM_SCENARIO} Keep gamma busy`,
  );
  await expect
    .poll(async () => (await hostActivityTimes(page)).length, {
      timeout: 30_000,
    })
    .toBeGreaterThan(0);
  const draft = "Plan the beta rollout across every active host";
  const composer = page.locator("textarea[data-new-session-form-textarea]");
  const typing = await typeMeasured(
    page,
    composer,
    draft,
    testInfo,
    "new-session-alpha",
  );
  const { delays } = typing;
  const overlapping = (await hostActivityTimes(page)).filter(
    (time) => time >= typing.startedAt && time <= typing.endedAt,
  );
  console.log(
    `[E2E] New Session typing latency (ms): max ${Math.max(...delays).toFixed(1)} over ${delays.length} keys in ${(typing.endedAt - typing.startedAt).toFixed(0)} ms, with ${overlapping.length} live gamma relay updates during typing; samples ${delays.map((delay) => delay.toFixed(1)).join(", ")}`,
  );
  expect(
    overlapping.length,
    "live gamma updates arrived during the measured keystrokes",
  ).toBeGreaterThan(0);

  await hostField.locator("[data-host-scope-trigger]").click();
  await page.locator(`[data-host-scope-host="${hostId(ids, beta)}"]`).click();
  await expect(page).toHaveURL(
    `${remoteClientURL}${relayPath(beta, "/new-session")}`,
  );
  await expect(hostField.locator("[data-host-scope-trigger]")).toHaveAttribute(
    "data-host-scope-trigger",
    hostId(ids, beta),
  );
  await expect(composer).toHaveValue(draft);
  await expect(projectChooser).toContainText("multi-host-collision-project");
  await captureBoth(page, "new-session-host-selector");

  await page.locator("[data-new-session-submit-button]").click();
  await expect(page).toHaveURL(
    new RegExp(`${relayPath(beta, "/projects/")}[^/]+/sessions/[^/]+$`),
    { timeout: 30_000 },
  );
  await expect(page.locator("[data-session-page]")).toContainText(
    MULTI_HOST_REPLY,
    { timeout: 30_000 },
  );

  await current.startTurn(
    alpha,
    `${MULTI_HOST_APPROVAL_SCENARIO} Ask before running`,
  );
  const inboxLink = await openInboxFromSidebar(page);
  const needsAttention = inboxSection(page, "needsAttention");
  const active = inboxSection(page, "active");
  const alphaPending = inboxRow(needsAttention, hostId(ids, alpha));
  await expect(alphaPending).toHaveCount(1, { timeout: 30_000 });
  await expect(alphaPending).toContainText(HOST_ICONS[0]);
  await expect(alphaPending).toContainText("Approval");
  await expect(inboxRow(active, hostId(ids, gamma))).toContainText(
    HOST_ICONS[2],
  );
  const betaRow = inboxRow(
    page.locator("[data-multi-host-section]"),
    hostId(ids, beta),
  );
  await expect(betaRow.first()).toContainText(HOST_ICONS[1]);
  await expect(inboxLink.getByTestId("sidebar-nav-badge-default")).toHaveText(
    "1",
  );

  // Host chips filter the merged rows.
  await hostChip(page, hostId(ids, beta)).click();
  await expect(page).toHaveURL(/\/-\/inbox\?host=/);
  await expect(
    inboxRow(page.locator("[data-multi-host-section]"), hostId(ids, alpha)),
  ).toHaveCount(0);
  await expect(betaRow.first()).toBeVisible();
  await page.getByRole("button", { name: /^All hosts/ }).click();
  await expect(alphaPending).toHaveCount(1);
  // Host-marked cards fit a narrow phone without horizontal overflow.
  await page.setViewportSize({ width: 320, height: 700 });
  expect(
    await page
      .locator("[data-multi-host-row]")
      .evaluateAll((rows) =>
        rows.some(
          (row) =>
            row.scrollWidth > row.clientWidth ||
            row.getBoundingClientRect().right > 320,
        ),
      ),
    "a merged row overflows at 320px",
  ).toBe(false);
  await page.setViewportSize(WORKSPACE);
  await captureBoth(page, "merged-inbox");

  const opened = sockets.length;
  await alphaPending.click();
  await expect(page).toHaveURL(
    new RegExp(
      `${relayPath(alpha, "/projects/")}[^/]+/sessions/${current.sessionId}$`,
    ),
  );
  const approve = page
    .locator("[data-session-input-inner]")
    .getByRole("button", { name: "1 Yes", exact: true });
  await approve.click({ timeout: 30_000 });
  await expect(page.locator("[data-session-page]")).toContainText(
    MULTI_HOST_APPROVAL_DONE,
    { timeout: 30_000 },
  );
  await openInboxFromSidebar(page);
  await expect(alphaPending).toHaveCount(0, { timeout: 30_000 });
  await expect(inboxRow(active, hostId(ids, gamma))).toHaveCount(1);
  await expect(inboxLink.getByTestId("sidebar-nav-badge-default")).toHaveCount(
    0,
  );
  expect(sockets.length, "warm reuse opens no relay sockets").toBe(opened);
  console.log(
    `[E2E] Relay sockets: ${opened} before opening the approval, ${sockets.length} after approving and returning`,
  );
});

test("host dropdown keeps colliding All Sessions and Projects data per host", async ({
  page,
  remoteClientURL,
}) => {
  const hosts = requireHosts();
  const [alpha, beta, gamma] = hosts;
  const ids = await provisionHosts(page, remoteClientURL, {
    enableWorkspace: true,
  });
  const sockets = observeRelaySockets(page);
  await page.goto(`${remoteClientURL}${relayPath(alpha, "/sessions")}`);
  const main = page.locator("main");
  const trigger = page.locator("[data-host-scope-trigger]");
  await expect(trigger).toHaveAttribute(
    "data-host-scope-trigger",
    hostId(ids, alpha),
    { timeout: 30_000 },
  );
  await expect(main).toContainText(alpha.expectedFixtureText);

  await trigger.click();
  const menu = page.locator("[data-host-scope-menu]");
  for (const host of hosts) {
    await expect(
      menu.locator(`[data-host-scope-host="${hostId(ids, host)}"]`),
    ).toHaveAttribute(
      "data-host-scope-status",
      host === alpha ? "current" : "connected",
      { timeout: 30_000 },
    );
  }
  if (process.env.YEP_E2E_UI_CAPTURE_DIR) {
    await page.setViewportSize(DESKTOP);
    await expect(menu).toBeVisible();
    await recordUiCapture(page, "all-sessions-host-dropdown-desktop", DESKTOP);
    await page.setViewportSize(WORKSPACE);
  }
  const opened = sockets.length;

  // Every host has the same project path, project id and fixture session id.
  for (const host of [beta, gamma]) {
    if (!(await menu.isVisible())) await trigger.click();
    await menu.locator(`[data-host-scope-host="${hostId(ids, host)}"]`).click();
    await expect(page).toHaveURL(
      `${remoteClientURL}${relayPath(host, "/sessions")}`,
    );
    await expect(trigger).toHaveAttribute(
      "data-host-scope-trigger",
      hostId(ids, host),
    );
    await expect(main).toContainText(host.expectedFixtureText);
    for (const other of hosts) {
      if (other !== host) {
        await expect(main).not.toContainText(other.expectedFixtureText);
      }
    }
  }

  // Projects: the colliding project id opens each host's own sessions.
  await page
    .locator('[data-sidebar] a[data-sidebar-nav-item][href$="/projects"]')
    .click();
  await expect(page).toHaveURL(
    `${remoteClientURL}${relayPath(gamma, "/projects")}`,
  );
  const { projectId } = requireHarness();
  const projectLink = main.locator(`a[href*="project=${projectId}"]`);
  await expect(projectLink).toHaveAttribute(
    "href",
    new RegExp(`^${relayPath(gamma, "/sessions")}\\?`),
  );
  await trigger.click();
  await menu.locator(`[data-host-scope-host="${hostId(ids, beta)}"]`).click();
  await expect(page).toHaveURL(
    `${remoteClientURL}${relayPath(beta, "/projects")}`,
  );
  await expect(projectLink).toHaveAttribute(
    "href",
    new RegExp(`^${relayPath(beta, "/sessions")}\\?`),
  );
  await projectLink.click();
  await expect(page).toHaveURL(
    new RegExp(`${relayPath(beta, "/sessions")}\\?.*project=${projectId}`),
  );
  await expect(main).toContainText(beta.expectedFixtureText);
  await expect(main).not.toContainText(alpha.expectedFixtureText);
  await expect(main).not.toContainText(gamma.expectedFixtureText);
  expect(sockets.length, "host switches reuse warm connections").toBe(opened);
});

interface MuxCircuitLog {
  /** `mux_open` requests per relay username, in order. */
  opens: Array<{ circuitId: number; username: string }>;
  /** Circuit ids the relay answered with `mux_opened`. */
  opened: Set<number>;
}

/** Follows circuit control frames on the page's relay `/mux` socket. */
function observeMuxCircuits(page: Page): MuxCircuitLog {
  const muxUrl = relaySiblingUrl(requireHarness().relayUrl, "mux");
  const log: MuxCircuitLog = { opens: [], opened: new Set() };
  const parse = (payload: string | Buffer) => {
    if (typeof payload !== "string") return null;
    try {
      return JSON.parse(payload) as {
        type?: string;
        circuitId?: number;
        username?: string;
      };
    } catch {
      return null;
    }
  };
  page.on("websocket", (socket) => {
    if (socket.url() !== muxUrl) return;
    socket.on("framesent", ({ payload }) => {
      const frame = parse(payload);
      if (frame?.type === "mux_open" && frame.username && frame.circuitId) {
        log.opens.push({
          circuitId: frame.circuitId,
          username: frame.username,
        });
      }
    });
    socket.on("framereceived", ({ payload }) => {
      const frame = parse(payload);
      if (frame?.type === "mux_opened" && frame.circuitId) {
        log.opened.add(frame.circuitId);
      }
    });
  });
  return log;
}

function circuitOpens(log: MuxCircuitLog, host: MultiHostRelayTarget) {
  return log.opens.filter((open) => open.username === host.username);
}

test("one stopped server goes Offline alone and Retry restores it", async ({
  page,
  remoteClientURL,
}) => {
  const current = requireHarness();
  const hosts = requireHosts();
  const [alpha, beta, gamma] = hosts;
  const ids = await provisionHosts(page, remoteClientURL, {
    enableWorkspace: true,
  });
  await startReplyTurns(hosts);
  const circuits = observeMuxCircuits(page);
  // Enter the merged Inbox from alpha, so the tab borrows alpha's connection.
  // Opened cold, it borrows whichever host answers first; a tab borrowing
  // gamma keeps that connection reconnecting after a Retry, by design.
  await page.goto(`${remoteClientURL}${relayPath(alpha, "/sessions")}`);
  await expect(page.locator("[data-host-scope-trigger]")).toHaveAttribute(
    "data-host-scope-trigger",
    hostId(ids, alpha),
    { timeout: 30_000 },
  );
  await openInboxFromSidebar(page);
  await expectChipsConnected(page, hosts, ids);
  const sections = page.locator("[data-multi-host-section]");
  for (const host of hosts) {
    await expect(inboxRow(sections, hostId(ids, host)).first()).toBeVisible();
  }

  await current.stopHost(gamma);
  await expect(
    hostChip(page, hostId(ids, gamma)).locator("[data-host-status]"),
  ).toHaveAttribute("data-host-status", "offline", { timeout: 30_000 });
  await expect(page.getByText(`Offline: ${gamma.displayName}.`)).toBeVisible();
  await expect(inboxRow(sections, hostId(ids, gamma))).toHaveCount(0);
  await expectChipsConnected(page, [alpha, beta], ids);
  await expect(inboxRow(sections, hostId(ids, alpha)).first()).toBeVisible();
  await expect(inboxRow(sections, hostId(ids, beta)).first()).toBeVisible();

  await page.getByRole("button", { name: "Active hosts…" }).first().click();
  const dialog = page.getByTestId("active-hosts-dialog");
  const gammaStatus = dialog.getByTestId(
    `active-hosts-status-${hostId(ids, gamma)}`,
  );
  const gammaRetry = dialog
    .locator(`[data-host-id="${hostId(ids, gamma)}"]`)
    .getByRole("button", { name: "Retry" });
  await expect(gammaStatus).toHaveText("Offline");
  for (const host of [alpha, beta]) {
    await expect(
      dialog.getByTestId(`active-hosts-status-${hostId(ids, host)}`),
    ).toHaveText("Connected");
  }
  await captureBoth(page, "active-hosts-dialog");

  // Offline here only by the reconnect grace: its transport still retries
  // in the background and could win a race with Retry once the server is
  // back. A Retry while the server is still down replaces that transport
  // with a fresh dial, which fails and leaves nothing redialing gamma.
  const beforeFailedRetry = circuitOpens(circuits, gamma).length;
  await gammaRetry.click();
  await expect
    .poll(() => circuitOpens(circuits, gamma).length)
    .toBeGreaterThan(beforeFailedRetry);
  await expect(gammaRetry).toBeVisible({ timeout: 30_000 });
  await expect(gammaStatus).toHaveText("Offline");

  await current.restartHost(gamma);
  const beforeRetry = circuitOpens(circuits, gamma).length;
  // Nothing redials an Offline host behind the user's back.
  await page.waitForTimeout(1_000);
  expect(circuitOpens(circuits, gamma)).toHaveLength(beforeRetry);
  await expect(gammaStatus).toHaveText("Offline");

  await gammaRetry.click();
  await expect(gammaStatus).toHaveText("Connected", { timeout: 30_000 });
  const retried = circuitOpens(circuits, gamma).slice(beforeRetry);
  expect(retried.length, "Retry opened a fresh gamma circuit").toBeGreaterThan(
    0,
  );
  expect(
    retried.some((open) => circuits.opened.has(open.circuitId)),
    "the relay opened Retry's gamma circuit",
  ).toBe(true);
  await closeActiveHostsDialog(page);
  await expect(page.getByText(`Offline: ${gamma.displayName}.`)).toHaveCount(0);

  await current.startTurn(gamma, `${MULTI_HOST_STREAM_SCENARIO} Gamma is back`);
  await expect(
    inboxRow(inboxSection(page, "active"), hostId(ids, gamma)),
  ).toContainText(HOST_ICONS[2], { timeout: 30_000 });
  await expect(inboxRow(sections, hostId(ids, alpha)).first()).toBeVisible();
});

test("unchecking a host in Active Hosts prunes its rows at once", async ({
  page,
  remoteClientURL,
}) => {
  const hosts = requireHosts();
  const [, beta] = hosts;
  const ids = await provisionHosts(page, remoteClientURL, {
    enableWorkspace: true,
  });
  await startReplyTurns([beta]);
  await page.goto(`${remoteClientURL}/-/inbox`);
  await expectChipsConnected(page, hosts, ids);
  const sections = page.locator("[data-multi-host-section]");
  const betaRows = inboxRow(sections, hostId(ids, beta));
  await expect(betaRows.first()).toBeVisible();

  await page.locator("[data-multi-host-sidebar-control]").click();
  const dialog = page.getByTestId("active-hosts-dialog");
  const usage = dialog.getByTestId("active-hosts-mux-usage");
  await expect(usage).toContainText("3 / 5 mux");
  await dialog
    .locator(`[data-host-id="${hostId(ids, beta)}"]`)
    .getByRole("checkbox")
    .uncheck();
  await expect(usage).toContainText("2 / 5 mux");
  await expect(betaRows).toHaveCount(0);
  await closeActiveHostsDialog(page);
  await expect(hostChip(page, hostId(ids, beta))).toHaveCount(0);
  await expect(betaRows).toHaveCount(0);
  await expect(page.getByTestId("multi-host-sidebar-count")).toHaveText("2/2");
});
