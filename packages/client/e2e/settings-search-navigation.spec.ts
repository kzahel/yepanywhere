import { expect, test } from "./fixtures.js";
import { recordUiCapture } from "./support/ui-capture.js";
import {
  startTypingDiagnostics,
  typingAckLimitMs,
} from "./support/typing-diagnostics.js";

test("selecting a settings category clears the search", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${baseURL}/settings`);

  const skipOnboarding = page.getByRole("button", {
    name: "Skip all",
    exact: true,
  });
  if (await skipOnboarding.isVisible()) {
    await skipOnboarding.click();
  }

  const search = page.getByRole("searchbox", { name: "Search settings" });
  await expect(search).toBeVisible();
  await search.fill("theme");
  await expect(search).toHaveValue("theme");

  await page
    .locator("[data-settings-category-nav]")
    .getByRole("button", { name: /Speech backends/ })
    .click();

  await expect(page).toHaveURL(/\/settings\/speech$/);
  await expect(search).toHaveValue("");
});

for (const viewport of [
  { width: 1000, height: 600 },
  { width: 375, height: 812 },
]) {
  test(`find the Router panel and jump to its controls at ${viewport.width}px`, async ({
    page,
    baseURL,
  }) => {
    test.skip(process.platform === "win32", "The local router requires Unix.");
    await page.setViewportSize(viewport);
    await page.goto(`${baseURL}/settings`);
    const search = page.getByRole("searchbox", { name: "Search settings" });
    await search.pressSequentially("router");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("router");
    const panel = page.getByRole("region", { name: "Agent Auth Router" });
    await expect(
      page.getByRole("link", { name: "Sign in to Codex" }),
    ).toHaveCount(0);
    await expect(panel.locator("strong mark").first()).toHaveText("Router");
    await expect(
      panel.getByRole("button", { name: "Connect local router" }),
    ).toBeVisible();
    await recordUiCapture(page, `settings-search-router-${viewport.width}`);
    await panel.locator("[data-settings-origin]").click();
    await expect(page).toHaveURL(/\/settings\/providers$/);
    await expect(panel).toHaveAttribute("data-settings-jump-flash", "");
  });

  test(`search results save and navigate safely at ${viewport.width}px`, async ({
    page,
    baseURL,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.goto(`${baseURL}/settings`);
    const search = page.getByRole("searchbox", { name: "Search settings" });
    // Cold acquisition exercises the complete eligible settings corpus. Native
    // key events measure the retained rendered prefix, independent of IPC time.
    await search.focus();
    const attachTypingDiagnostics = await startTypingDiagnostics(search);
    await search.evaluate((element) => {
      const input = element as HTMLInputElement;
      const samples: Array<{ value: string; elapsed: number }> = [];
      Object.assign(window, { settingsSearchTyping: samples });
      input.addEventListener("keydown", (event) => {
        const start = event.timeStamp;
        input.addEventListener(
          "input",
          () => {
            requestAnimationFrame(() =>
              requestAnimationFrame(() => {
                samples.push({
                  value: input.value,
                  elapsed: performance.now() - start,
                });
              }),
            );
          },
          { once: true },
        );
      });
    });
    await page.keyboard.type("activity", { delay: 80 });
    const results = page.locator("[data-settings-search-results]");
    await expect(results).toHaveAttribute("aria-busy", "false");
    const samples = await page.evaluate(
      () =>
        (
          window as unknown as {
            settingsSearchTyping: Array<{ value: string; elapsed: number }>;
          }
        ).settingsSearchTyping,
    );
    const maxMs = Math.max(...samples.map((sample) => sample.elapsed));
    await attachTypingDiagnostics(
      testInfo,
      `settings-search-${viewport.width}`,
      samples,
      maxMs,
    );
    expect(samples.map((sample) => sample.value)).toEqual(
      Array.from("activity", (_, index) => "activity".slice(0, index + 1)),
    );
    expect(maxMs, JSON.stringify(samples)).toBeLessThanOrEqual(
      typingAckLimitMs,
    );
    const activity = results.locator(
      '[data-settings-item="show-session-activity-in-tab-title"]',
    );
    await expect(activity).toBeVisible();
    await expect(
      results.locator('[data-settings-item="language"]'),
    ).toHaveCount(0);
    await expect(results.locator('[data-settings-item="theme"]')).toHaveCount(
      0,
    );
    await expect(activity.locator("[data-settings-origin]")).toHaveAttribute(
      "aria-label",
      "Go to Appearance › Show Session Activity in Tab Title",
    );
    await recordUiCapture(page, `settings-search-activity-${viewport.width}`);
    await activity.locator("[data-settings-origin]").click();
    await expect(page).toHaveURL(/\/settings\/appearance$/);
    await expect(activity).toHaveCount(0);
    await expect(
      page.locator('[data-settings-item="show-session-activity-in-tab-title"]'),
    ).toHaveAttribute("data-settings-jump-flash", "");

    await page.goto(`${baseURL}/settings`);
    await search.fill("Default Busy Send");
    await expect(
      page.locator('[data-settings-item="default-busy-send"]'),
    ).toBeVisible();
    await expect(page.locator("[data-toolbar-search]")).toBeHidden();
    await search.fill("theme");
    const theme = page.locator('[data-settings-item="theme"]');
    await theme.getByRole("radio", { name: "Dark", exact: true }).click();
    await expect(search).toHaveValue("theme");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await theme.locator("strong").click();
    await expect(page).toHaveURL(/\/settings\/appearance$/);
    await expect(theme).toHaveAttribute("data-settings-jump-flash", "");

    await page.goto(`${baseURL}/settings`);
    await search.fill("Webhook URL");
    const input = page.getByRole("textbox", {
      name: "Webhook URL",
      exact: true,
    });
    const save = page.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeVisible();
    const original = await input.inputValue();
    const value = `https://example.test/settings-search-${viewport.width}`;
    try {
      await input.fill(value);
      const saved = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/settings") &&
          response.request().method() === "PUT",
      );
      await input.press("Enter");
      expect((await saved).ok()).toBe(true);
      await expect(save).toBeDisabled();
      await expect(search).toHaveValue("Webhook URL");
      await input.scrollIntoViewIfNeeded();
      await recordUiCapture(
        page,
        `settings-search-confirmation-${viewport.width}`,
      );
      const row = input.locator("xpath=ancestor::*[@data-settings-item][1]");
      await row.locator("strong").click();
      await expect(page).not.toHaveURL(/\/settings$/);
      await expect(input).toHaveValue(value);
    } finally {
      const restored = await page.request.put(`${baseURL}/api/settings`, {
        headers: { "X-Yep-Anywhere": "true" },
        data: { lifecycleWebhookUrl: original || null },
      });
      expect(restored.ok()).toBe(true);
    }
  });
}
