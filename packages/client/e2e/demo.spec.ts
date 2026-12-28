/**
 * The static interactive demo (plan 202 step 6; topics/website-product-
 * communication.md#interactive-demo). The real client runs over the
 * in-browser demo transport from a static server: every request stays on
 * this origin, nothing fails or logs an error, and the scripted workspace
 * answers approvals, prompts, new sessions and review comments.
 */
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, sep } from "node:path";
import { type Page, expect, test } from "@playwright/test";
import {
  startTypingDiagnostics,
  typingAckLimitMs,
} from "./support/typing-diagnostics";
import { recordUiCapture } from "./support/ui-capture";

const ACME = "L1VzZXJzL2FsZXgtZGV2L2NvZGUvYWNtZS1hcGk";
const MOBILE_KIT = "L1VzZXJzL2FsZXgtZGV2L2NvZGUvbW9iaWxlLWtpdA";
const RATE_LIMIT_SESSION = "3f1c2a90-5b7e-4c1d-9a2e-0d4b8c6e1f01";
const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

let server: Server;
let origin: string;

test.beforeAll(async () => {
  const root = process.env.YEP_DEMO_DIST;
  if (!root) throw new Error("YEP_DEMO_DIST is set by demo-global-setup.ts");
  // GitHub Pages serves demo.html as /demo/index.html; everything else 404s.
  server = createServer((request, response) => {
    const pathname = decodeURIComponent(
      new URL(request.url ?? "/", "http://demo.invalid").pathname,
    );
    const relative = pathname.startsWith("/demo/")
      ? pathname.slice("/demo/".length) || "demo.html"
      : null;
    const file = relative === null ? null : normalize(join(root, relative));
    if (!file?.startsWith(root + sep)) {
      response.writeHead(404).end();
      return;
    }
    readFile(file).then(
      (body) => {
        response.writeHead(200, {
          "Content-Type":
            CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
        });
        response.end(body);
      },
      () => response.writeHead(404).end(),
    );
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Everything the page did that a zero-backend demo must never do. */
function watchProblems(page: Page): string[] {
  const problems: string[] = [];
  page.on("console", (message) => {
    const text = message.text();
    if (message.type() === "error" || message.type() === "warning")
      problems.push(`console ${message.type()}: ${text}`);
  });
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
  page.on("requestfailed", (request) =>
    problems.push(`failed request: ${request.url()}`),
  );
  page.on("request", (request) => {
    const url = request.url();
    if (
      !url.startsWith(`${origin}/`) &&
      !url.startsWith("data:") &&
      !url.startsWith("blob:")
    )
      problems.push(`outbound request: ${url}`);
  });
  page.on("response", (response) => {
    if (response.status() >= 400)
      problems.push(`HTTP ${response.status()}: ${response.url()}`);
  });
  return problems;
}

/** Requests the demo workspace could not answer, recorded as marks. */
function unhandledRequests(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    performance
      .getEntriesByName("ya-demo-unhandled")
      .map((entry) => String((entry as PerformanceMark).detail)),
  );
}

const yes = (page: Page) => page.getByRole("button", { name: /^1?\s*Yes$/ });

test("desktop workspace: approval, follow-up, Source Control, settings", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const problems = watchProblems(page);
  await page.goto(`${origin}/demo/`);

  // Landing: the real inbox with each tier and every provider.
  await expect(page).toHaveURL(/#\/inbox$/);
  await expect(page.getByText("Needs Attention").first()).toBeVisible();
  await expect(page.getByText("Active").first()).toBeVisible();
  await expect(page.getByText("Recent Activity").first()).toBeVisible();
  await expect(page.locator("[data-demo-banner]")).toContainText(
    "Runs locally in your browser",
  );

  // Approving the pending edit finishes the call and streams the follow-up.
  await page.getByText("Fix flaky webhook retry test").first().click();
  await yes(page).click();
  await expect(
    page.getByText("The retry test is now deterministic").first(),
  ).toBeVisible();
  await expect(yes(page)).toHaveCount(0);
  // The earlier turn stays in the transcript after the turn's catch-up read.
  await expect(
    page.getByText("The webhook retry test is flaky in CI").first(),
  ).toBeAttached();

  // A typed follow-up appears at once and gets a streamed, scripted reply.
  const composer = page.locator("textarea").first();
  await composer.click();
  await composer.fill("Also cover the jitter with a test, please.");
  await page.keyboard.press("Enter");
  await expect(
    page.getByText("Also cover the jitter with a test, please.").first(),
  ).toBeVisible();
  await expect(
    page.getByText("Want me to apply it and add a test?").first(),
  ).toBeVisible();

  // Source Control: a multi-hunk diff and a review comment kept in memory.
  await page.goto(`${origin}/demo/#/git-status?projectId=${ACME}`);
  await page.getByText("orders.ts", { exact: true }).first().click();
  await expect(page.getByText("createOrderLimit").first()).toBeVisible();
  await page.locator('[data-diff-line="6"]').first().click();
  await page
    .getByPlaceholder("Comment on this line…")
    .fill("Should the limit be configurable per key?");
  await page.getByRole("button", { name: "Add to review" }).click();
  await page.goto(`${origin}/demo/#/inbox`);
  await page.goto(`${origin}/demo/#/git-status?projectId=${ACME}`);
  const pending = page.getByRole("tab", { name: /Pending Comments\s*1/ });
  await expect(pending).toBeVisible();

  // Submitting the review previews it, then delivers it to a session of the
  // same project, which answers.
  await pending.click();
  await page.getByRole("button", { name: "Submit review…" }).click();
  await expect(
    page.getByText("Should the limit be configurable per key?").first(),
  ).toBeVisible();
  await page.getByRole("button", { name: /^Submit 1$/ }).click();
  await expect(page).toHaveURL(new RegExp(`#/projects/${ACME}/sessions/`));
  await expect(
    page.getByText("Please address these review comments").first(),
  ).toBeVisible();
  await expect(
    page.getByText("Want me to apply it and add a test?").first(),
  ).toBeVisible();

  // Appearance: themes switch live.
  await page.goto(`${origin}/demo/#/settings/appearance`);
  for (const [label, theme] of [
    ["Light", "light"],
    ["Very Dark", "verydark"],
    ["Dark", "dark"],
  ] as const) {
    await page.getByRole("radio", { name: label, exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  }

  // A deep link survives a refresh: the route lives in the hash.
  await page.goto(
    `${origin}/demo/#/projects/${ACME}/sessions/${RATE_LIMIT_SESSION}`,
  );
  expect(await unhandledRequests(page)).toEqual([]);
  await page.reload();
  await expect(page.getByText("Rate limiting is live").first()).toBeVisible();

  // Transcript file links stay inside the demo and open the file viewer.
  expect(
    await page
      .locator("a[href]")
      .evaluateAll((anchors) =>
        anchors
          .map((anchor) => anchor.getAttribute("href") ?? "")
          .filter((href) => /^\/(?:demo\/)?projects\//.test(href)),
      ),
  ).toEqual([]);
  await page
    .locator("a", { hasText: "src/middleware/rateLimit.ts" })
    .first()
    .click();
  await expect(
    page
      .getByText("export function rateLimit")
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  // Denying a pending command streams the agent's acknowledgement instead.
  await page.goto(`${origin}/demo/#/inbox`);
  await page
    .getByText("Upgrade to Node 24 and refresh the lockfile")
    .first()
    .click();
  await page.getByRole("button", { name: /^\d?\s*No$/ }).click();
  await expect(
    page.getByText("No problem, I won't run the suite").first(),
  ).toBeVisible();

  // Reset restores the initial workspace (a reload, which clears the marks).
  expect(await unhandledRequests(page)).toEqual([]);
  await page.getByRole("button", { name: "Reset demo" }).click();
  await expect(page).toHaveURL(/#\/inbox$/);
  await expect(page.getByText("Approval", { exact: true })).toHaveCount(2);

  expect(await unhandledRequests(page)).toEqual([]);
  expect(problems).toEqual([]);
});

test("browser storage, push and new-tab links stay inside the demo", async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: "allow",
  });
  const page = await context.newPage();
  const problems = watchProblems(page);
  await page.goto(`${origin}/demo/`);
  await expect(page.getByText("Needs Attention").first()).toBeVisible();

  // Another tab on this origin (the hosted /remote/ client on
  // yepanywhere.com) changes its own theme; the demo keeps its own.
  const foreign = await context.newPage();
  await foreign.goto(`${origin}/not-the-demo`);
  await foreign.evaluate(() =>
    localStorage.setItem("yep-anywhere-theme", "light"),
  );
  await page.waitForTimeout(300);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  // Notifications and Devices register no push service worker.
  for (const category of ["notifications", "devices"]) {
    await page.goto(`${origin}/demo/#/settings/${category}`);
    await expect(page.getByText("Settings").first()).toBeVisible();
    await page.waitForTimeout(500);
  }
  expect(
    await page.evaluate(() =>
      navigator.serviceWorker.getRegistrations().then((list) => list.length),
    ),
  ).toBe(0);

  // A middle-click opens the session in a new tab at its hash route.
  await page.goto(`${origin}/demo/#/inbox`);
  await page.evaluate(() => {
    const opened: string[] = [];
    (window as unknown as { opened: string[] }).opened = opened;
    window.open = (url?: string | URL) => {
      opened.push(String(url));
      return null;
    };
  });
  await page
    .getByRole("link", { name: /Add rate limiting to POST/ })
    .first()
    .click({ button: "middle" });
  expect(
    await page.evaluate(
      () => (window as unknown as { opened: string[] }).opened,
    ),
  ).toEqual([`/demo/#/projects/${ACME}/sessions/${RATE_LIMIT_SESSION}`]);

  // Starting a session (which remembers its prompt) leaves no IndexedDB
  // database and nothing in the origin's real localStorage.
  await page.goto(`${origin}/demo/#/new-session?projectId=${MOBILE_KIT}`);
  const composer = page.locator("textarea").first();
  await composer.click();
  await composer.fill("Make the image cache size configurable");
  await page.keyboard.press("Enter");
  await expect(
    page.getByText("already has an offline image cache").first(),
  ).toBeVisible();
  expect(await foreign.evaluate(() => indexedDB.databases())).toEqual([]);
  expect(await foreign.evaluate(() => Object.keys(localStorage))).toEqual([
    "yep-anywhere-theme",
  ]);
  expect(
    await foreign.evaluate(() =>
      Object.keys(sessionStorage).filter((key) => !key.startsWith("ya-demo:")),
    ),
  ).toEqual([]);

  expect(await unhandledRequests(page)).toEqual([]);
  expect(problems).toEqual([]);
  await context.close();
});

test("typing in a streaming session acknowledges every key", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const problems = watchProblems(page);
  await page.goto(`${origin}/demo/`);
  // The running Codex session streams its reply once it is opened.
  await page.getByText("Investigate slow dashboard render").first().click();
  const composer = page.locator("textarea").first();
  await expect(composer).toBeVisible();
  await composer.focus();
  const attachDiagnostics = await startTypingDiagnostics(composer);
  await composer.evaluate((element) => {
    const field = element as HTMLTextAreaElement & {
      acks: { value: string; latency: number }[];
    };
    field.acks = [];
    field.addEventListener("keydown", (event) =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() =>
          field.acks.push({
            value: field.value,
            latency: performance.now() - event.timeStamp,
          }),
        ),
      ),
    );
  });
  const lastAck = () =>
    composer.evaluate(
      (element) =>
        (element as unknown as { acks: { value: string }[] }).acks.at(-1)
          ?.value,
    );
  const text = "Can we keep the grid virtualized on phones too?";
  let typed = "";
  for (const character of text) {
    await page.keyboard.type(character);
    typed += character;
    await expect.poll(lastAck).toBe(typed);
  }
  // The transcript kept streaming while the keys were typed.
  await expect(page.getByText("renders 500 projects in").first()).toBeVisible();
  const acks = await composer.evaluate(
    (element) =>
      (element as unknown as { acks: { value: string; latency: number }[] })
        .acks,
  );
  expect(acks.map((ack) => ack.value)).toEqual(
    [...text].map((_, index) => text.slice(0, index + 1)),
  );
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue(text);
  const maxMs = Math.max(...acks.map((ack) => ack.latency));
  await attachDiagnostics(testInfo, "demo-composer", acks, maxMs);
  testInfo.annotations.push({
    type: "typing-max-ms",
    description: `${maxMs.toFixed(1)} ms over ${acks.length} keys`,
  });
  expect(maxMs).toBeLessThan(typingAckLimitMs());
  expect(await unhandledRequests(page)).toEqual([]);
  expect(problems).toEqual([]);
});

test("phone: banner fits and a new session streams its reply", async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  const problems = watchProblems(page);
  await page.goto(`${origin}/demo/`);
  await expect(page.getByText("Needs Attention").first()).toBeVisible();
  const banner = page.locator("[data-demo-banner]");
  await expect(banner).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  const box = await banner.boundingBox();
  expect(box?.width).toBeLessThanOrEqual(375);

  // Every changed file in acme-api opens in the phone diff viewer.
  for (const [file, text] of [
    ["config.ts", "rateLimits"],
    ["rateLimit.ts", "RateLimitOptions"],
    ["orders.ts", "createOrderLimit"],
    ["rateLimit.test.ts", "Retry-After"],
  ] as const) {
    await page.goto(`${origin}/demo/#/git-status?projectId=${ACME}`);
    await page.getByText(file, { exact: true }).first().click();
    await expect(
      page.getByText(text).filter({ visible: true }).first(),
    ).toBeVisible();
    await expect(page.getByText("Something went wrong")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }

  await page.goto(`${origin}/demo/#/new-session?projectId=${MOBILE_KIT}`);
  const composer = page.locator("textarea").first();
  await composer.click();
  await composer.fill("Make the image cache size configurable");
  // Enter adds a line on touch keyboards; the send button submits.
  await page.locator("[data-new-session-submit-button]").click();
  await expect(page).toHaveURL(/#\/projects\/[^/]+\/sessions\//);
  await expect(
    page.getByText("already has an offline image cache").first(),
  ).toBeVisible();
  expect(await unhandledRequests(page)).toEqual([]);
  expect(problems).toEqual([]);
  await context.close();
});

test("Fleet Inbox and Project Boss: cross-host approval, host filter, boss rail", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const problems = watchProblems(page);
  await page.goto(`${origin}/demo/`);

  // The Inbox header offers Local | Fleet once the paired hosts load.
  const fleetTab = page.getByTestId("inbox-scope-fleet");
  await expect(fleetTab).toBeVisible();
  await fleetTab.click();
  await expect(page).toHaveURL(/#\/inbox\?scope=fleet$/);
  await expect(page.getByTestId("fleet-inbox")).toBeVisible();
  await expect(page.getByTestId("fleet-connection-summary")).toContainText(
    "3/3 warm",
  );
  await expect(page.getByText("macbook-pro").first()).toBeVisible();
  await expect(page.getByText("build-box").first()).toBeVisible();
  await expect(page.getByText("cloud-dev").first()).toBeVisible();

  // Cross-host supervisor tree shows the pending approval on cloud-dev.
  const passkeyRow = page
    .getByText("Build the passkey settings screen")
    .first();
  await expect(passkeyRow).toBeVisible();
  await expect(
    page.getByText("Ship order exports end to end").first(),
  ).toBeVisible();

  // Host filter scopes the Fleet Inbox to one host, then back to All.
  await page
    .getByTestId("fleet-host-chip")
    .filter({ hasText: "cloud-dev" })
    .click();
  await expect(passkeyRow).toBeVisible();
  await page.getByTestId("fleet-host-all").click();

  // Approving the peer tool call updates the Fleet Inbox live via SSE.
  const passkeyChild = page.locator("li", {
    hasText: "Build the passkey settings screen",
  });
  await passkeyChild.getByTestId("fleet-approve").click();
  await expect(passkeyChild.getByTestId("fleet-approve")).toHaveCount(0);

  // Clicking a local macbook-pro boss row opens it inside the demo with its
  // Project Boss rail and live workers.
  await page.getByText("Ship order exports end to end").first().click();
  await expect(
    page.getByText("Nothing needs you right now").first(),
  ).toBeVisible();
  const bossButton = page.getByRole("button", { name: /^Boss of/ });
  await expect(bossButton).toBeVisible();
  await bossButton.click();
  const bossRegion = page.getByRole("region", { name: "Boss of" });
  await expect(
    bossRegion.getByText("Add the CSV export endpoint").first(),
  ).toBeVisible();
  await expect(
    bossRegion.getByText("Build the export dialog").first(),
  ).toBeVisible();
  await expect(
    bossRegion.getByText("Review the export query plan").first(),
  ).toBeVisible();

  // Opening an active worker streams its scripted completion turn.
  await bossRegion.getByText("Add the CSV export endpoint").first().click();
  await expect(page.getByText("GET /v1/orders/export").first()).toBeVisible();
  await expect(page.getByText("is ready and tested").first()).toBeVisible();

  expect(await unhandledRequests(page)).toEqual([]);
  expect(problems).toEqual([]);
});

test("captures for visual review", async ({ browser }) => {
  test.skip(
    !process.env.YEP_E2E_UI_CAPTURE_DIR,
    "Set YEP_E2E_UI_CAPTURE_DIR to record captures",
  );
  for (const [name, viewport, mobile] of [
    ["desktop", { width: 1000, height: 600 }, false],
    ["phone", { width: 375, height: 812 }, true],
  ] as const) {
    const context = await browser.newContext({
      viewport,
      isMobile: mobile,
      hasTouch: mobile,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    await page.goto(`${origin}/demo/`);
    await expect(page.getByText("Needs Attention").first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await recordUiCapture(page, `demo-${name}-inbox`);
    await page.getByText("Fix flaky webhook retry test").first().click();
    await expect(yes(page)).toBeVisible();
    await recordUiCapture(page, `demo-${name}-approval`);
    await yes(page).click();
    await expect(
      page.getByText("The retry test is now deterministic").first(),
    ).toBeVisible();
    await page.mouse.move(0, 0);
    await recordUiCapture(page, `demo-${name}-approved`);
    await page.goto(`${origin}/demo/#/inbox?scope=fleet`);
    await expect(
      page.getByText("Build the passkey settings screen").first(),
    ).toBeVisible();
    await recordUiCapture(page, `demo-${name}-fleet`);
    await page.getByText("Ship order exports end to end").first().click();
    await expect(
      page.getByText("Nothing needs you right now").first(),
    ).toBeVisible();
    await page.getByRole("button", { name: /^Boss of/ }).click();
    await expect(
      page
        .getByRole("region", { name: "Boss of" })
        .getByText("Review the export query plan")
        .first(),
    ).toBeVisible();
    await recordUiCapture(page, `demo-${name}-boss`);
    await page.goto(`${origin}/demo/#/git-status?projectId=${ACME}`);
    await page.getByText("orders.ts", { exact: true }).first().click();
    await expect(
      page.getByText("createOrderLimit").filter({ visible: true }).first(),
    ).toBeVisible();
    await recordUiCapture(page, `demo-${name}-diff`);
    await context.close();
  }
});
