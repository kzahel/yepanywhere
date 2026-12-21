import type { Page } from "@playwright/test";
import { join } from "node:path";
import { e2ePaths, expect, test } from "./fixtures.js";
import { recordUiCapture } from "./support/ui-capture.js";

/**
 * Grouped image reads show the images, not just their filenames.
 *
 * Once YA materializes tool-result media the stored result keeps its metadata
 * and drops the provider's bytes, so the strip reads each file back through the
 * session's media route.
 */

const mockProjectPath = join(e2ePaths.tempDir, "mockproject");
const projectId = Buffer.from(mockProjectPath).toString("base64url");
const sessionId = "explored-images-001";

async function openExploredGroup(page: Page, baseURL: string) {
  await page.goto(`${baseURL}/projects/${projectId}/sessions/${sessionId}`);
  const skip = page.getByRole("button", { name: "Skip all", exact: true });
  if (
    await skip
      .waitFor({ state: "visible", timeout: 750 })
      .then(() => true)
      .catch(() => false)
  ) {
    await skip.click();
  }
  const summary = page.locator("[data-conversation-activity-summary]");
  if (await summary.count()) await summary.first().click();
  await expect(page.locator("[data-explored-entry]")).toHaveCount(2, {
    timeout: 15000,
  });
}

test("grouped image reads show thumbnails that open the viewer", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1000, height: 600 });
  await openExploredGroup(page, baseURL);

  await page.getByRole("button", { name: "diagram.png", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("img", { name: "diagram.png" })).toBeVisible();
  await page.keyboard.press("Escape");

  const toggle = page.getByRole("button", { name: "2 images" });
  await expect(toggle).toBeVisible();
  await toggle.click();
  const thumbnails = page.locator("[data-explored-images] img");
  await expect(thumbnails).toHaveCount(2, { timeout: 15000 });
  for (const thumbnail of await thumbnails.all()) {
    await expect
      .poll(
        async () =>
          await thumbnail.evaluate(
            (image) => (image as HTMLImageElement).naturalWidth,
          ),
        { timeout: 15000 },
      )
      .toBeGreaterThan(0);
  }
  await page.evaluate(() => {
    const decode = HTMLImageElement.prototype.decode;
    // The fixture's 512px badge is the incoming image. Hold its real decode
    // at publication so this test can step while the replacement is pending.
    const badgeGate = new Promise<void>((resolve) => {
      window.addEventListener(
        "release-badge-decode",
        () => {
          HTMLImageElement.prototype.decode = decode;
          resolve();
        },
        { once: true },
      );
    });
    HTMLImageElement.prototype.decode = async function () {
      await decode.call(this);
      if (this.naturalWidth === 512) await badgeGate;
    };
  });
  const releaseBadge = () =>
    page.evaluate(() =>
      window.dispatchEvent(new Event("release-badge-decode")),
    );

  try {
    await thumbnails.first().click();
    const outgoing = dialog.getByRole("img", { name: "diagram.png" });
    await expect(outgoing).toBeVisible();
    await dialog.getByRole("button", { name: "Next image" }).click();
    const loading = dialog.getByText("2 of 2 · Loading badge.png…");
    await expect(loading).toBeVisible();
    await expect(outgoing).toBeVisible();

    await page.keyboard.press("ArrowLeft");
    await expect(dialog.getByText("1 of 2", { exact: true })).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(loading).toBeVisible();
    await expect(outgoing).toBeVisible();
    const controller = page.getByRole("group", {
      name: /File viewer: .*badge\.png/,
    });
    const expectStatusAboveController = async () => {
      await expect
        .poll(async () => {
          const [statusBox, controllerBox] = await Promise.all([
            loading.boundingBox(),
            controller.boundingBox(),
          ]);
          return (
            !!statusBox &&
            !!controllerBox &&
            statusBox.y + statusBox.height <= controllerBox.y
          );
        })
        .toBe(true);
    };
    await expectStatusAboveController();
    await recordUiCapture(page, "slideshow-loading-desktop");

    await page.setViewportSize({ width: 375, height: 812 });
    await expect(loading).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Next image" }),
    ).toBeVisible();
    await expectStatusAboveController();
    await recordUiCapture(page, "slideshow-loading-phone");

    await releaseBadge();
    await expect(dialog.getByRole("img", { name: "badge.png" })).toBeVisible();
    await page.keyboard.press("ArrowLeft");
    await expect(outgoing).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(dialog.getByRole("img", { name: "badge.png" })).toBeVisible();
    await dialog.getByRole("button", { name: "Jump to source" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(
      page
        .locator("[data-explored-entry]")
        .getByRole("button", { name: "badge.png", exact: true }),
    ).toBeFocused();
  } finally {
    await releaseBadge();
  }
  if (process.env.YEP_E2E_UI_CAPTURE_DIR) {
    // Fresh navigation avoids the known session-pane offset after a live resize.
    for (const [name, width, height] of [
      ["desktop", 1000, 600],
      ["phone", 375, 812],
    ] as const) {
      await page.setViewportSize({ width, height });
      await openExploredGroup(page, baseURL!);
      await page.getByRole("button", { name: "2 images" }).click();
      await expect(thumbnails).toHaveCount(2);
      await recordUiCapture(page, `inline-media-${name}`);
    }
  }
});
