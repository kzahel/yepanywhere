import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { e2ePaths, expect, test } from "./fixtures.js";

const mockProjectPath = join(e2ePaths.tempDir, "mockproject");
const projectId = Buffer.from(mockProjectPath).toString("base64url");
const sessionId = "provider-child-layout-001";
const agentId = "layout-child";

const viewports = [
  { name: "desktop", width: 1000, height: 600 },
  { name: "mobile", width: 375, height: 812 },
] as const;

test.use({ serviceWorkers: "block" });

async function capture(page: Page, name: string) {
  const directory = process.env.YEP_E2E_UI_CAPTURE_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  await page.screenshot({
    animations: "disabled",
    path: join(directory, name),
  });
}

for (const viewport of viewports) {
  test(`shows a provider child in the read-only session shell on ${viewport.name}`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto(
      `${baseURL}/projects/${projectId}/sessions/${sessionId}/agents/${agentId}`,
    );

    const heading = page.getByRole("heading", {
      level: 1,
      name: "Inspect the provider child layout",
    });
    const header = heading.locator("xpath=ancestor::header");
    await expect(heading).toBeVisible({ timeout: 10_000 });
    await expect(header.getByText("Explore", { exact: true })).toBeVisible();

    const parentLink = page.getByRole("link", { name: /Subagent of:/ });
    await expect(parentLink).toBeVisible();
    await expect(parentLink).toHaveAttribute(
      "href",
      new RegExp(`/projects/${projectId}/sessions/${sessionId}$`),
    );
    await expect(page.getByText("Read-only", { exact: true })).toBeVisible();

    const transcript = page
      .locator("[data-session-messages]")
      .getByText("The compact title layout keeps the transcript visible.");
    await expect(transcript).toBeVisible();

    const footer = page.getByRole("contentinfo");
    await expect(footer.getByText("Read-only native subagent")).toBeVisible();
    const openParent = footer.getByRole("link", { name: "Open parent →" });
    await expect(openParent).toBeVisible();
    await expect(page.locator("[data-composer-input]")).toHaveCount(0);

    const headerBox = await header.boundingBox();
    const parentBox = await parentLink.boundingBox();
    const transcriptBox = await transcript.boundingBox();
    const footerBox = await footer.boundingBox();
    if (!headerBox || !parentBox || !transcriptBox || !footerBox) {
      throw new Error("Provider child shell has no layout box");
    }
    // The shell keeps the regular session header row height.
    expect(headerBox.height).toBeGreaterThanOrEqual(44);
    expect(headerBox.height).toBeLessThan(52);
    expect(parentBox.y).toBeGreaterThanOrEqual(
      headerBox.y + headerBox.height - 1,
    );
    expect(transcriptBox.y).toBeGreaterThan(parentBox.y + parentBox.height);
    expect(footerBox.y).toBeGreaterThan(transcriptBox.y);
    expect(footerBox.y + footerBox.height).toBeLessThanOrEqual(
      viewport.height + 1,
    );

    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(hasHorizontalOverflow).toBe(false);

    await capture(
      page,
      `provider-child-session-${viewport.name}-${viewport.width}x${viewport.height}.png`,
    );

    if (viewport.name === "mobile") {
      await header
        .getByRole("button", { name: "Open sidebar", exact: true })
        .click();
      await expect(
        page.locator("[data-sidebar]:visible").first(),
      ).toBeVisible();
    }
  });
}
