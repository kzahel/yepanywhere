import type { Request } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import {
  startTypingDiagnostics,
  typingAckLimitMs,
} from "./support/typing-diagnostics.js";
import { recordUiCapture } from "./support/ui-capture.js";

test.use({ serviceWorkers: "block" });

test("Gateway drafts wait for metadata and survive concurrent settings updates while typing", async ({
  page,
  baseURL,
}, testInfo) => {
  let releaseVersion = () => {};
  const versionReady = new Promise<void>((resolve) => {
    releaseVersion = resolve;
  });
  await page.route("**/api/version*", async (route) => {
    const response = await route.fetch();
    await versionReady;
    await route.fulfill({ response });
  });

  let releaseSettings = () => {};
  const settingsReady = new Promise<void>((resolve) => {
    releaseSettings = resolve;
  });
  // Replaced with a held promise while the endpoint's save is to stay out.
  let releaseEndpointSave = () => {};
  let endpointSaveReady = Promise.resolve();
  // Keep the mutation browser-owned: exercise the real settings response and
  // retained store without changing the shared fixture's server settings.
  let overrides: Record<string, unknown> = {
    claudeGatewayDisablePlanMode: false,
    gatewayServices: [
      {
        id: "local",
        label: "",
        shortName: "",
        url: "http://localhost:4141",
        enabled: true,
        autoStop: false,
        autoStopAfterSeconds: 300,
        codexEnabled: false,
        codexWireApi: "responses",
      },
    ],
    defaultGatewayServiceId: "local",
  };
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() === "GET") {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({
        response,
        json: {
          ...body,
          settings: { ...body.settings, ...overrides },
        },
      });
      return;
    }
    if (route.request().method() !== "PUT") return route.continue();
    const response = await page.request.get(route.request().url());
    const body = await response.json();
    await settingsReady;
    await endpointSaveReady;
    overrides = { ...overrides, ...route.request().postDataJSON() };
    await route.fulfill({
      response,
      json: { ...body, settings: { ...body.settings, ...overrides } },
    });
  });

  try {
    await page.setViewportSize({ width: 1000, height: 600 });
    await page.goto(`${baseURL}/settings/providers`);
    await expect(
      page.locator('[data-settings-item="providers-idle-reap-hours"]'),
    ).toBeVisible();
    // This differs from the loading default, proving settings have reached
    // React while version metadata is still held.
    await expect(
      page.getByRole("switch", { name: "Disable plan mode", exact: true }),
    ).not.toBeChecked();
    const url = page.getByRole("textbox", {
      name: "Endpoint",
      exact: true,
    });
    await expect(url).toHaveCount(0);
    releaseVersion();
    await expect(url).toBeVisible();
    await url.click();
    await url.press("ControlOrMeta+A");
    await url.press("Backspace");
    await url.evaluate((element) => {
      const input = element as HTMLInputElement;
      (window as unknown as { gatewayTyping: number[] }).gatewayTyping = [];
      input.addEventListener("keydown", () => {
        const start = performance.now();
        input.addEventListener(
          "input",
          () =>
            requestAnimationFrame(() => {
              (
                window as unknown as { gatewayTyping: number[] }
              ).gatewayTyping.push(performance.now() - start);
            }),
          { once: true },
        );
      });
    });
    let typed = "";
    for (const character of "http://gateway.example.test:4141") {
      typed += character;
      if (typed.length === 4) {
        await page
          .locator("#provider-claude-gateway-disable-agent input")
          .evaluate((element) => (element as HTMLInputElement).click());
      }
      if (typed.length === 8) releaseSettings();
      await url.pressSequentially(character);
      await expect(url).toHaveValue(typed, { timeout: 100 });
    }
    await expect(
      page.getByRole("switch", { name: "Disable Agent tool", exact: true }),
    ).not.toBeChecked();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { gatewayTyping: number[] }).gatewayTyping
              .length,
        ),
      )
      .toBe(typed.length);
    const samples = await page.evaluate(
      () => (window as unknown as { gatewayTyping: number[] }).gatewayTyping,
    );
    expect(Math.max(...samples), JSON.stringify(samples)).toBeLessThanOrEqual(
      100,
    );

    // The id names the entry it is typed into, so the field must outlive every
    // value it passes through. Leaving the URL also starts a save, whose answer
    // is held so that it lands between two known keystrokes.
    endpointSaveReady = new Promise<void>((resolve) => {
      releaseEndpointSave = resolve;
    });
    const isEndpointSave = (request: Request) =>
      request.method() === "PUT" &&
      new URL(request.url()).pathname === "/api/settings" &&
      request.postDataJSON().gatewayServices?.[0]?.url === typed;
    const endpointSave = page.waitForRequest(isEndpointSave);
    const endpointAnswer = page.waitForResponse((response) =>
      isEndpointSave(response.request()),
    );
    const more = page.locator("#provider-gateway-services details");
    await more.locator("summary").click();
    await expect(more).toHaveAttribute("open", "");
    await endpointSave;
    const id = page.getByRole("textbox", { name: "Service id", exact: true });
    const idField = await id.elementHandle();
    await id.click();
    const lineStartKey =
      process.platform === "darwin" ? "Meta+ArrowLeft" : "Home";
    // Typing uppercase or punctuation inside an id normalizes in place without
    // jumping the caret to the end.
    await page.keyboard.press(lineStartKey);
    await page.keyboard.press("ArrowRight");
    for (const key of ["G", "P", "U", "_"]) {
      await page.keyboard.press(key);
    }
    await expect(id).toHaveValue("lgpu-ocal");
    expect(
      await id.evaluate((element) => ({
        start: (element as HTMLInputElement).selectionStart,
        end: (element as HTMLInputElement).selectionEnd,
      })),
    ).toEqual({ start: 5, end: 5 });
    // Replacing a letter with its own uppercase keeps the caret in place even
    // though the normalized value matches the previous draft state.
    await page.keyboard.press(lineStartKey);
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("L");
    await page.keyboard.press("x");
    await expect(id).toHaveValue("lxgpu-ocal");
    await id.press("ControlOrMeta+A");
    await id.press("Backspace");
    const attachTypingDiagnostics = await startTypingDiagnostics(id);
    // Keys go to the page, not the locator, which would focus a lost field.
    const renamed = "renamed-gateway";
    for (const [index, character] of [...renamed].entries()) {
      if (index === 7) {
        expect(overrides.gatewayServices).toMatchObject([
          { url: "http://localhost:4141" },
        ]);
        releaseEndpointSave();
      }
      await page.keyboard.press(character);
      if (index === 7) {
        await (await endpointAnswer).finished();
        await expect(
          page.locator("#provider-gateway-services [aria-live='polite']"),
        ).toHaveText("Saves when you leave the field");
      }
    }
    await expect(id).toHaveValue(renamed);
    await expect(id).toBeFocused();
    expect(
      await id.evaluate((element, field) => element === field, idField),
    ).toBe(true);
    await expect(more).toHaveAttribute("open", "");
    type IdSample = {
      firstFrameValue?: string;
      secondFrameMs?: number;
      secondFrameValue?: string;
      retained?: boolean;
    };
    const readIdSamples = () =>
      id.evaluate(
        (element) =>
          (
            element as HTMLInputElement & {
              typingDiagnostics: { keys: IdSample[] };
            }
          ).typingDiagnostics.keys,
      );
    await expect
      .poll(
        async () =>
          (await readIdSamples()).filter((sample) => sample.retained).length,
      )
      .toBe(renamed.length);
    const idSamples = await readIdSamples();
    // Keys do not wait for frames, so a frame may already show later ones too.
    for (const [index, sample] of idSamples.entries()) {
      for (const value of [sample.firstFrameValue, sample.secondFrameValue]) {
        expect(value?.startsWith(renamed.slice(0, index + 1))).toBe(true);
        expect(renamed.startsWith(value ?? "?")).toBe(true);
      }
    }
    const maxIdMs = Math.max(
      ...idSamples.map((sample) => sample.secondFrameMs ?? Number.NaN),
    );
    await attachTypingDiagnostics(
      testInfo,
      "gateway-service-id",
      idSamples,
      maxIdMs,
    );
    expect(maxIdMs).toBeLessThan(typingAckLimitMs());
    await id.blur();
    await expect
      .poll(() => overrides)
      .toMatchObject({
        gatewayServices: [{ id: renamed }],
        defaultGatewayServiceId: renamed,
      });
    await expect(id).toHaveValue(renamed);
    await expect(more).toHaveAttribute("open", "");
    await expect(
      page.getByText("Server changed", { exact: false }),
    ).toHaveCount(0);
    await recordUiCapture(page, "gateway-desktop");
    await page.setViewportSize({ width: 375, height: 812 });
    // The responsive Settings shell remounts its pane across this breakpoint.
    // Click retries against the mounted input before capturing the phone layout.
    await url.click();
    await recordUiCapture(page, "gateway-phone");
  } finally {
    releaseVersion();
    releaseSettings();
    releaseEndpointSave();
  }
});

for (const width of [375, 1000, 1100, 1200, 1400]) {
  test(`provider limits keep readable text at ${width}px`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({
      width,
      height: width === 375 ? 812 : 600,
    });
    await page.goto(`${baseURL}/settings/providers`);
    const firstRow = page.locator(
      '[data-settings-item="providers-subagent-max-depth"]',
    );
    await expect(firstRow).toBeVisible();

    for (const fontSize of [16, 20]) {
      await page.evaluate((size) => {
        document.documentElement.style.fontSize = `${size}px`;
      }, fontSize);
      for (const id of [
        "providers-subagent-max-depth",
        "providers-idle-reap-hours",
      ]) {
        const row = page.locator(`[data-settings-item="${id}"]`);
        await expect
          .poll(() =>
            row.evaluate((element) => {
              const info = element.querySelector("[data-settings-info]");
              if (!info) throw new Error("Missing setting explanation");
              return (
                info.getBoundingClientRect().width /
                element.getBoundingClientRect().width
              );
            }),
          )
          .toBeGreaterThan(0.4);
        expect(
          await row.evaluate(
            (element) => element.scrollWidth <= element.clientWidth + 1,
          ),
        ).toBe(true);
      }
    }

    await page.evaluate(() => {
      document.documentElement.style.fontSize = "";
    });
    await firstRow.scrollIntoViewIfNeeded();
    await expect(
      page.getByText("Server changed", { exact: false }),
    ).toHaveCount(0);
    await expect(
      page.locator('[data-settings-item="providers-post-compact-replay"]'),
    ).toHaveCount(0);
    await recordUiCapture(page, `providers-${width}`);
  });
}
