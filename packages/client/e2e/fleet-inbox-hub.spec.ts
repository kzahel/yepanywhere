import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import type { FleetInboxResponse } from "@yep-anywhere/shared";
import type { PeerHost } from "../../server/src/peer-api/connection-contracts.js";
import type { PeerRoute } from "../../server/src/peer-api/state.js";
import { e2ePaths, expect, test } from "./fixtures.js";
import {
  type MultiHostRelayHarness,
  type MultiHostRelayTarget,
  startMultiHostRelayHarness,
} from "./support/multi-host-relay-harness.js";
import {
  FLEET_LAUNCH_SCENARIO,
  MULTI_HOST_APPROVAL_DONE,
  MULTI_HOST_APPROVAL_SCENARIO,
  MULTI_HOST_HELD_SCENARIO,
  MULTI_HOST_REPLY,
} from "./support/multi-host-scenarios.js";
import { recordUiCapture } from "./support/ui-capture.js";

const desktop = { width: 1280, height: 800 };
const mobile = { width: 390, height: 844 };
const icons = ["☁️", "🍏", "🏋️"] as const;
const operations = [
  "inbox",
  "followInbox",
  "session",
  "requests",
  "respond",
  "createSession",
  "receipt",
  "followReceipt",
];
let harness: MultiHostRelayHarness;
let hub: Host;
let a: Host;
let b: Host;

async function owner(target: MultiHostRelayTarget, icon: string) {
  let cookie = "";
  async function api(
    path: string,
    body?: object,
    method = body ? "POST" : "GET",
  ) {
    const response = await fetch(target.server.baseUrl + "/api" + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Yep-Anywhere": "true",
        Cookie: cookie,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok)
      throw new Error(
        `${target.displayName} ${method} ${path}: ${response.status} ${await response.text()}`,
      );
    cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    if (response.status === 204) return undefined;
    return response.json();
  }
  const password = randomUUID();
  await api("/auth/enable", { password });
  await api("/auth/login", { password });
  const { identity }: { identity: PeerHost } = await api("/peers");
  expect(identity.icon).toBe(icon);
  await api(
    "/settings",
    {
      agentApiManagementEnabled: true,
      agentApiEnabled: target === harness.hosts[0],
    },
    "PUT",
  );
  await api("/projects", { path: harness.projectPath, gitInit: false });
  return {
    target,
    api,
    cookie,
    icon,
    identity,
    id: identity.serverId,
    sessionId: harness.sessionId,
  };
}

type Host = Awaited<ReturnType<typeof owner>>;

async function pair(worker: Host, transport: "direct" | "relay") {
  let invitation = await worker.api("/peers/incoming", {
    sourceServerId: hub.id,
    projects: [harness.projectId],
    operations,
    expiresAt: Date.now() + 600_000,
    acknowledgeExecutionAuthority: "server-account",
  });
  let route: PeerRoute;
  if (transport === "relay") {
    // Manual invitations carry only a UUID. Rotate the same scoped grant through
    // Server Connections to remember the launcher's icon and register a peer-only relay.
    const bootstrap = await worker.api(
      "/peers/connections/bootstrap?sourceServerId=" + hub.id,
    );
    const grant = await worker.api("/peers/connections/grant", {
      identity: hub.identity,
      expectedCredential: bootstrap.incoming,
      expectedPolicyRevision: bootstrap.policyRevision,
      operationId: randomUUID(),
      relayUrl: harness.relayUrl,
    });
    invitation = grant.invitation;
    route = {
      kind: "relay",
      url: grant.relay.url,
      username: grant.relay.username,
    };
    await worker.api("/peers/connections/" + hub.id, { label: "Hub" }, "PATCH");
  } else {
    route = {
      kind: "direct",
      url: worker.target.server.wsUrl.replace("/api/ws", "/peer/ws"),
    };
  }
  await hub.api("/peers/outgoing", {
    invitation,
    route,
    operations,
    allowAgentSessions: true,
  });
}

function sessionPath(host: Host) {
  return `/projects/${harness.projectId}/sessions/${host.sessionId}`;
}

// All state lives on our own profiles. Avoid starting the unrelated seeded YA server.
test.use({
  viewport: desktop,
  baseURL: "about:blank",
  draftSessionIds: [],
  resetNewSessionDraft: false,
});
test.beforeAll(async ({ relayWsURL }, info) => {
  // The same three-server startup hit 15 s on CI (gaps/multi-host-e2e-setup-timeout.md).
  info.setTimeout(45_000);
  harness = await startMultiHostRelayHarness({
    relayUrl: relayWsURL,
    testRoot: e2ePaths.tempDir,
    hostIcons: icons,
    syntheticTurns: true,
    profileNames: ["hub", "worker-a", "worker-b"],
    serveBuiltClient: true,
    env: { AUTH_DISABLED: "false", YEP_PROVIDER_HOST_ENABLED: "false" },
  });
  try {
    const [first, second, third] = harness.hosts;
    if (!first || !second || !third) throw new Error("Missing fleet host");
    [hub, a, b] = await Promise.all([
      owner(first, icons[0]),
      owner(second, icons[1]),
      owner(third, icons[2]),
    ]);
    await pair(a, "direct");
    await pair(b, "relay");
    await hub.api(
      `/sessions/${hub.sessionId}/metadata`,
      { title: "Coordinate the release" },
      "PUT",
    );
    await hub.api(sessionPath(hub) + "/resume", {
      message: FLEET_LAUNCH_SCENARIO,
    });
    await expect
      .poll(async () => {
        const data: FleetInboxResponse = await hub.api("/fleet/inbox");
        const rows = data.recentActivity;
        return [a, b].map((worker) => {
          const child = rows.find(
            (row) =>
              row.serverId === worker.id &&
              row.createdBy?.sessionId === hub.sessionId &&
              row.createdBy.serverId === hub.id,
          );
          if (child) worker.sessionId = child.sessionId;
          return child?.createdBy?.trust;
        });
      })
      .toEqual(["peer-attested", "peer-attested"]);
    // A receiver's attestation can stitch the tree even if the Hub lost its own edge.
    const outgoing = await hub.api(
      sessionPath(hub) +
        "/relationships?direction=outgoing&type=created_session",
    );
    for (const worker of [a, b]) {
      expect(outgoing.relationships).toContainEqual(
        expect.objectContaining({
          type: "created_session",
          target: expect.objectContaining({
            kind: "remote-session",
            serverId: worker.id,
            sessionId: worker.sessionId,
          }),
          evidence: expect.arrayContaining([
            expect.objectContaining({ trust: "local-authenticated" }),
          ]),
        }),
      );
    }
  } catch (error) {
    console.log(harness.formatOutput());
    throw error;
  }
});
test.afterAll(async () => {
  await harness?.stop();
});

function chip(page: Page, host: Host) {
  return page
    .getByTestId("fleet-host-strip")
    .locator(`[data-fleet-host="${host.id}"]`);
}

function tree(page: Page) {
  return page.locator(`[data-fleet-tree="${hub.id}:${hub.sessionId}"]`);
}

function child(page: Page, worker: Host) {
  return tree(page).locator(
    `[data-fleet-child="${worker.id}:${worker.sessionId}"]`,
  );
}

async function openHub(page: Page, origin: string) {
  const sockets: string[] = [];
  const workerRequests: string[] = [];
  const workerOrigins = [a, b].map((worker) => worker.target.server.baseUrl);
  page.on("request", (request) => {
    if (workerOrigins.includes(new URL(request.url()).origin))
      workerRequests.push(request.url());
  });
  page.on("websocket", (socket) => sockets.push(socket.url()));
  const returnTo = `/-/relay/${hub.target.username}/inbox?scope=fleet`;
  const query = new URLSearchParams({
    u: hub.target.username,
    r: harness.relayUrl,
    returnTo,
  });
  await page.goto(origin + "/login/relay?" + query);
  const password = page.getByTestId("srp-password-input");
  await password.pressSequentially(hub.target.password);
  await expect(password).toHaveValue(hub.target.password);
  await page.getByTestId("login-button").click();
  await page.mouse.move(0, 0);
  await expect(page).toHaveURL(origin + returnTo);
  await expect(tree(page).getByTestId("fleet-host-spread")).toBeVisible();
  return () => {
    expect(sockets).toEqual([harness.relayUrl]);
    expect(workerRequests).toEqual([]);
  };
}

test("one relay socket carries the Hub tree and both external session links", async ({
  page,
  remotePreviewURL,
}) => {
  const assertHubOnly = await openHub(page, remotePreviewURL);
  await expect(page.getByTestId("fleet-host-chip")).toHaveCount(3);
  await expect(page.getByTestId("fleet-tree")).toHaveCount(1);
  for (const host of [hub, a, b]) {
    const status = chip(page, host);
    await expect(status).toHaveAttribute("data-fleet-host-status", "connected");
    await expect(status).toContainText(host.icon);
    // Its sessions have finished: their warm processes are not live rows.
    await expect(status.getByRole("img")).toHaveCount(0);
    await expect(status.locator("[data-fleet-host-telemetry]")).toHaveText(
      /^load \d+(\.\d)?\/\d+$/,
    );
    await expect(tree(page).getByTestId("fleet-host-spread")).toContainText(
      host.icon,
    );
  }
  await expect(tree(page).locator('[data-fleet-link="local"]')).toHaveAttribute(
    "href",
    `/-/relay/${hub.target.username}${sessionPath(hub)}`,
  );
  await tree(page).locator("[data-fleet-tree-toggle]").click();
  for (const worker of [a, b]) {
    const link = child(page, worker).locator('[data-fleet-link="external"]');
    await expect(link).toContainText(worker.icon);
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    await expect(link).toHaveAttribute(
      "href",
      `${remotePreviewURL}/-/relay/${worker.target.username}${sessionPath(worker)}`,
    );
  }
  await page.mouse.move(0, 0);
  await recordUiCapture(page, "fleet-desktop");
  await page.setViewportSize(mobile);
  await expect(child(page, b)).toBeVisible();
  for (const row of [tree(page), child(page, a), child(page, b)]) {
    expect(
      await row.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.getBoundingClientRect().right <= innerWidth,
      ),
    ).toBe(true);
  }
  await recordUiCapture(page, "fleet-mobile");
  assertHubOnly();
});

async function signInDirect(page: Page, host: Host) {
  const url = host.target.server.baseUrl;
  const [name, value] = host.cookie.split("=");
  if (!name || !value) throw new Error("Missing owner cookie");
  await page.context().addCookies([{ url, name, value }]);
  return url;
}

test("a live Worker B approval moves the tree into and out of Needs Attention", async ({
  page,
  remotePreviewURL,
}) => {
  const assertHubOnly = await openHub(page, remotePreviewURL);
  // The relay encrypts request paths. A second view of the same Hub can observe
  // the actual SSE response and must see the approval answered over the relay.
  const direct = await page.context().newPage();
  const url = await signInDirect(direct, hub);
  const [events] = await Promise.all([
    direct.waitForResponse(url + "/api/fleet/events"),
    direct.goto(url + "/inbox?scope=fleet"),
  ]);
  expect(events.status()).toBe(200);
  expect(events.headers()["content-type"]).toContain("text/event-stream");
  await expect(tree(direct).getByTestId("fleet-host-spread")).toBeVisible();
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  const attention = page.locator('[data-fleet-section="needsAttention"]');
  await expect(attention.getByTestId("fleet-tree")).toHaveCount(0);
  await b.api(`/sessions/${b.sessionId}/messages`, {
    message: MULTI_HOST_APPROVAL_SCENARIO,
    mode: "default",
  });
  await expect(attention.getByTestId("fleet-tree")).toHaveAttribute(
    "data-fleet-tree",
    `${hub.id}:${hub.sessionId}`,
  );
  const pending = child(page, b);
  await expect(pending.getByTestId("fleet-approve")).toBeVisible();
  await expect(pending.getByTestId("fleet-deny")).toBeVisible();
  await expect(child(direct, b).getByTestId("fleet-approve")).toBeVisible();
  const waiting = chip(page, b).getByRole("img", { name: "1 needs attention" });
  await expect(waiting).toHaveText("1");
  await recordUiCapture(page, "fleet-approval");
  if (process.env.YEP_E2E_UI_CAPTURE_DIR) {
    await page.setViewportSize({ width: 1000, height: 600 });
    await recordUiCapture(page, "fleet-approval-1000");
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(pending.getByTestId("fleet-deny")).toBeInViewport();
  await recordUiCapture(page, "fleet-approval-375");
  await pending.getByTestId("fleet-approve").click();
  await expect
    .poll(async () => JSON.stringify((await b.api(sessionPath(b))).messages))
    .toContain(MULTI_HOST_APPROVAL_DONE);
  await expect(attention.getByTestId("fleet-tree")).toHaveCount(0);
  await expect(waiting).toHaveCount(0);
  await expect(tree(page).getByTestId("fleet-host-spread")).toBeVisible();
  await expect(direct.getByTestId("fleet-approval")).toHaveCount(0);
  await expect(tree(direct).getByTestId("fleet-host-spread")).toBeVisible();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
  assertHubOnly();
});

test("direct Worker B Inbox and session header identify the Hub launcher", async ({
  page,
}) => {
  const url = await signInDirect(page, b);
  await page.goto(url + "/inbox");
  const launcher = page.getByTestId("inbox-peer-launcher");
  await expect(launcher).toHaveText("via ☁️ Hub");
  await launcher.click();
  await expect(page).toHaveURL(url + sessionPath(b));
  await expect(page.locator("[data-session-header]")).toContainText(
    /Launched by\s*☁️\s*Hub/,
  );
  await expect(page.locator("[data-session-page]")).toContainText(
    MULTI_HOST_REPLY,
  );
  await recordUiCapture(page, "worker-b-session");
});

test("Worker A stays cached through an outage and automatically rejoins", async ({
  page,
  remotePreviewURL,
}) => {
  // The restart and the real reconnect backoff took 8.7 s under local load.
  test.setTimeout(30_000);
  const assertHubOnly = await openHub(page, remotePreviewURL);
  const status = chip(page, a);
  const cached = child(page, a).getByTestId("fleet-cached");
  await tree(page).locator("[data-fleet-tree-toggle]").click();
  await expect(child(page, a)).toBeVisible();
  await harness.stopHost(a.target);
  await expect(status).toHaveAttribute(
    "data-fleet-host-status",
    /^(reconnecting|offline)$/,
  );
  await expect(status).toHaveAttribute("data-fleet-host-stale", "true");
  await expect(cached).toBeVisible();
  for (const host of [hub, b]) {
    await expect(chip(page, host)).toHaveAttribute(
      "data-fleet-host-status",
      "connected",
    );
    await expect(chip(page, host)).not.toHaveAttribute(
      "data-fleet-host-stale",
      "true",
    );
  }
  await expect(child(page, b)).toBeVisible();
  await page.mouse.move(0, 0);
  await recordUiCapture(page, "fleet-stale");
  await harness.restartHost(a.target, a.cookie);
  // Automatic recovery backs off 2, 4, then 8 seconds while the server starts.
  await expect(status).toHaveAttribute("data-fleet-host-status", "connected", {
    timeout: 15_000,
  });
  await expect(status).not.toHaveAttribute("data-fleet-host-stale", "true");
  await expect(child(page, a)).toBeVisible();
  await expect(cached).toHaveCount(0);
  assertHubOnly();
});

test("rows and scroll position hold still while Active sessions update", async ({
  page,
  remotePreviewURL,
}) => {
  const held: string[] = [];
  const serverOrder = async () => {
    const { active }: FleetInboxResponse = await hub.api("/fleet/inbox");
    return active.map((row) => `${row.serverId}:${row.sessionId}`);
  };
  try {
    for (let n = 1; n <= 8; n += 1) {
      const { sessionId } = await hub.api(
        `/projects/${harness.projectId}/session-creations`,
        {
          requestId: randomUUID(),
          provider: "claude",
          message: `${MULTI_HOST_HELD_SCENARIO} Task ${n}`,
        },
      );
      held.push(sessionId);
    }
    await expect.poll(async () => (await serverOrder()).length).toBe(8);

    await openHub(page, remotePreviewURL);
    await page.setViewportSize({ width: 1280, height: 480 });
    const rows = page.locator(
      '[data-fleet-section="active"] [data-testid="fleet-tree"]',
    );
    const shownOrder = () =>
      rows.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-fleet-tree")),
      );
    await expect(rows).toHaveCount(8);
    await expect(
      chip(page, hub).getByRole("img", { name: "8 active" }),
    ).toHaveText("8");
    const before = await shownOrder();

    // Scroll down to the last row, well short of the end of the page.
    const scroller = page.getByTestId("fleet-inbox");
    const last = before.at(-1)!;
    const { scrollTop, room } = await scroller.evaluate((element, key) => {
      // `scrollIntoView` would shift the clipped containers around it too.
      const row = element.querySelector(`[data-fleet-tree="${key}"]`)!;
      element.scrollTop +=
        row.getBoundingClientRect().top -
        element.getBoundingClientRect().top -
        element.clientHeight / 2;
      const { scrollTop, scrollHeight, clientHeight } = element;
      return { scrollTop, room: scrollHeight - clientHeight - scrollTop };
    }, last);
    expect(scrollTop).toBeGreaterThan(100);
    expect(room).toBeGreaterThan(100);
    /** The offset and where the Active rows start, once scrolling settles. */
    const position = () =>
      scroller.evaluate(async (element) => {
        // The browser adjusts an anchored offset as it renders a frame.
        for (let frame = 0; frame < 3; frame += 1)
          await new Promise(requestAnimationFrame);
        const active = element.querySelector('[data-fleet-section="active"]')!;
        return {
          scrollTop: element.scrollTop,
          activeTop:
            active.getBoundingClientRect().top -
            element.getBoundingClientRect().top,
        };
      });
    const start = await position();

    // A tree opens in Needs Attention above the visible rows, then leaves.
    const attention = page.locator(
      '[data-fleet-section="needsAttention"] [data-testid="fleet-tree"]',
    );
    await b.api(`/sessions/${b.sessionId}/messages`, {
      message: MULTI_HOST_APPROVAL_SCENARIO,
      mode: "default",
    });
    await expect(attention).toHaveCount(1);
    const pushed = await position();
    expect(pushed.scrollTop).toBe(scrollTop);
    expect(pushed.activeTop).toBeGreaterThan(start.activeTop + 50);
    const { needsAttention }: FleetInboxResponse =
      await hub.api("/fleet/inbox");
    const requestId = needsAttention[0]?.pendingRequestId;
    await hub.api(
      `/fleet/servers/${b.id}/sessions/${b.sessionId}/requests/${requestId}/response`,
      { response: "approve" },
    );
    await expect(attention).toHaveCount(0);
    expect(await position()).toEqual(start);

    // Make the last two rows the newest.
    for (const key of [before.at(-2)!, last]) {
      const id = key.slice(hub.id.length + 1);
      await hub.api(`/sessions/${id}/messages`, { message: "Go on" });
      await expect.poll(async () => (await serverOrder())[0]).toBe(key);
    }
    // The new title shows that the page has read past the new order.
    await hub.api(
      `/sessions/${last.slice(hub.id.length + 1)}/metadata`,
      { title: "Newest work" },
      "PUT",
    );
    await expect(rows.last()).toContainText("Newest work");
    expect(await shownOrder()).toEqual(before);
    expect(await position()).toEqual(start);
    await recordUiCapture(page, "fleet-scrolled");

    await page.getByTestId("fleet-refresh").click();
    await expect(rows.first()).toContainText("Newest work");
    expect(await shownOrder()).toEqual(await serverOrder());
    await recordUiCapture(page, "fleet-refreshed");
  } finally {
    await Promise.all(
      held.map((id) => hub.api(`/sessions/${id}/terminate`, {})),
    );
  }
});
