import { join } from "node:path";
import type { Page } from "@playwright/test";
import { e2ePaths, expect, test } from "./fixtures.js";
import {
  openSessionPage,
  projectId,
  sessionId,
} from "./support/session-page-harness.js";

/**
 * Arriving at a session from the Bang history page with keys typed before
 * the session loads: the early-typing hold must keep every key, in order,
 * and show them within 100 ms of the transcript.
 */

test.use({ serviceWorkers: "block", viewport: { width: 1200, height: 800 } });

const composerSelector = `[data-composer-input][data-draft-key="draft-message-${sessionId}"]`;

const bangObject = {
  id: "pin-bang",
  kind: "bang-command",
  createdAt: new Date().toISOString(),
  placementAfterMessageId: "1",
  command: "ls -la",
  cwd: join(e2ePaths.tempDir, "mockproject"),
  status: "done",
  exitCode: 0,
  durationMs: 12,
  stdoutPreview: "pin-bang-output.txt",
};

async function routeBangHistory(page: Page) {
  await page.route("**/api/bang-commands", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          json: { entries: [{ sessionId, projectId, object: bangObject }] },
        })
      : route.fallback(),
  );
}

/**
 * Records, per frame, when the session's transcript has loaded and when the
 * composer first holds the expected text, so a case can bound the gap. The
 * composer is already visible while the session loads; keys typed then are
 * held until the transcript arrives.
 */
async function probeComposer(page: Page) {
  await page.addInitScript((selector) => {
    const probe: { loaded?: number; matched?: number; expect?: string } = {};
    (window as unknown as { pinProbe: typeof probe }).pinProbe = probe;
    const tick = () => {
      const transcript = document.querySelector("[data-message-list]");
      if (transcript?.textContent?.includes("Previous message"))
        probe.loaded ??= performance.now();
      const input = document.querySelector<HTMLTextAreaElement>(selector);
      if (probe.expect !== undefined && input?.value === probe.expect)
        probe.matched ??= performance.now();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, composerSelector);
}

const probeResult = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { pinProbe: { loaded?: number; matched?: number } })
        .pinProbe,
  );

/**
 * Opens the Bang history page, takes one entry action, and types while the
 * session it opens is still loading.
 */
async function arriveFromBangHistory(
  page: Page,
  baseURL: string,
  action: string,
  typed: string,
  expected: string,
  release: () => void,
) {
  await page.goto(`${baseURL}/bang-commands`);
  await page.getByRole("button", { name: action }).click();
  await expect(page.locator("[data-session-title-skeleton]")).toBeVisible();
  await page.evaluate((text) => {
    (window as unknown as { pinProbe: { expect?: string } }).pinProbe.expect =
      text;
  }, expected);
  await page.keyboard.type(typed, { delay: 20 });
  release();
}

test("Edit from Bang history prefills the composer ahead of keys typed while loading, then clears the action from history", async ({
  page,
  baseURL,
}) => {
  await routeBangHistory(page);
  await probeComposer(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const session = await openSessionPage(page, baseURL, {
    owner: "none",
    holdSessionRead: held,
    arrive: (page) =>
      arriveFromBangHistory(
        page,
        baseURL,
        "Edit / re-issue command",
        " | wc",
        "!!ls -la | wc",
        release,
      ),
  });

  await expect(session.composer).toHaveValue("!!ls -la | wc");
  await expect(session.composer).toBeFocused();
  const probe = await probeResult(page);
  // Held keys land within 100 ms of the session loading.
  expect(
    (probe.matched ?? Number.POSITIVE_INFINITY) - (probe.loaded ?? 0),
  ).toBeLessThan(100);
  await expect
    .poll(() => page.evaluate(() => history.state?.usr ?? {}))
    .not.toHaveProperty("composerPrefill");
});

test("New from Bang history focuses the composer and keeps keys typed while loading", async ({
  page,
  baseURL,
}) => {
  await routeBangHistory(page);
  await probeComposer(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const session = await openSessionPage(page, baseURL, {
    owner: "none",
    holdSessionRead: held,
    arrive: (page) =>
      arriveFromBangHistory(
        page,
        baseURL,
        "New command in session",
        "!!pwd",
        "!!pwd",
        release,
      ),
  });

  await expect(session.composer).toHaveValue("!!pwd");
  await expect(session.composer).toBeFocused();
  const probe = await probeResult(page);
  // Held keys land within 100 ms of the session loading.
  expect(
    (probe.matched ?? Number.POSITIVE_INFINITY) - (probe.loaded ?? 0),
  ).toBeLessThan(100);
  await expect
    .poll(() => page.evaluate(() => history.state?.usr ?? {}))
    .not.toHaveProperty("focusComposer");
});
