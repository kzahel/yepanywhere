import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { e2ePaths, expect, test } from "./fixtures.js";

// This project is seeded for this test alone (support/default-profile.ts):
// the shared mockproject can hold sessions earlier tests left active, which
// correctly make the Project Queue action appear.
const idleProjectPath = join(e2ePaths.tempDir, "idle-queue-project");
const projectId = Buffer.from(idleProjectPath).toString("base64url");
const sessionId = "idle-queue-session-001";

test.use({ serviceWorkers: "block" });

async function expectNoIdleProjectQueueAction(page: Page) {
  const action = page.getByRole("button", {
    name: "Queue for Project Queue",
  });
  await expect(action).toHaveCount(0);
}

test("hides the current-session Project Queue action while idle", async ({
  page,
  baseURL,
}) => {
  const captureDir = process.env.YEP_E2E_UI_CAPTURE_DIR;
  if (captureDir) mkdirSync(captureDir, { recursive: true });

  await page.addInitScript(() => {
    localStorage.setItem(
      "yep-anywhere-session-toolbar-presence",
      JSON.stringify({ projectQueue: "pin" }),
    );
  });

  await page.setViewportSize({ width: 1000, height: 600 });
  await page.goto(`${baseURL}/projects/${projectId}/sessions/${sessionId}`);
  await page
    .locator("[data-composer-input]")
    .fill("Queue this after the project is idle");
  await expectNoIdleProjectQueueAction(page);
  if (captureDir) {
    await page.screenshot({
      animations: "disabled",
      path: join(captureDir, "desktop-1000x600.png"),
    });
  }

  await page.setViewportSize({ width: 375, height: 812 });
  await expectNoIdleProjectQueueAction(page);
  if (captureDir) {
    await page.screenshot({
      animations: "disabled",
      path: join(captureDir, "phone-375x812.png"),
    });
  }
});
