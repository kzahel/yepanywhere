import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures.js";
import { recordUiCapture } from "./support/ui-capture.js";

test("copies the source URL behind a WebFont name into a fresh browser", async ({
  browser,
  context,
  page,
  baseURL,
}) => {
  const source = "https://fonts.example/Narrow.woff2?v=4";
  const fontFile = fileURLToPath(
    new URL(
      "../src/assets/fonts/source-serif-4/source-serif-4-latin-normal.woff2",
      import.meta.url,
    ),
  );
  const permissions = ["clipboard-read", "clipboard-write"];
  await context.grantPermissions(permissions, { origin: baseURL });
  await context.route(source, (route) =>
    route.fulfill({ path: fontFile, contentType: "font/woff2" }),
  );
  await page.addInitScript((source) => {
    localStorage.setItem("yep-anywhere-output-ui-font", "webfont");
    localStorage.setItem(
      "yep-anywhere-output-ui-webfont",
      JSON.stringify({ source }),
    );
  }, source);
  await page.goto(`${baseURL}/settings/appearance`);
  await page
    .getByRole("radiogroup", { name: "UI font", exact: true })
    .getByRole("radio", { name: /WebFont/ })
    .click();
  const name = page.getByRole("textbox", { name: "Font URL or name" });
  await expect(name).toHaveValue("Narrow");
  await name.press("ControlOrMeta+a");
  await name.press("ControlOrMeta+c");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(source);
  const fresh = await browser.newContext();
  try {
    await fresh.grantPermissions(permissions, { origin: baseURL });
    await fresh.route(source, (route) =>
      route.fulfill({ path: fontFile, contentType: "font/woff2" }),
    );
    const dest = await fresh.newPage();
    await dest.goto(`${baseURL}/settings/appearance`);
    await dest
      .getByRole("radiogroup", { name: "Prose font", exact: true })
      .getByRole("radio", { name: /WebFont/ })
      .click();
    const field = dest.getByRole("textbox", { name: "Font URL or name" });
    await dest.evaluate((text) => navigator.clipboard.writeText(text), copied);
    await field.press("ControlOrMeta+v");
    await expect(field).toHaveValue("Narrow");
    await expect(
      dest.getByRole("dialog").getByText("var", { exact: true }),
    ).toBeVisible();
    expect(
      await dest.evaluate(
        () =>
          JSON.parse(localStorage.getItem("yep-anywhere-output-prose-webfont")!)
            .source,
      ),
    ).toBe(source);
  } finally {
    await fresh.close();
  }
});

test("restores a WebFont and its italic face from the server slot", async ({
  page,
  baseURL,
}) => {
  const source = "https://fonts.example/normal.woff2";
  const italicUrl = "https://fonts.example/italic.woff2";
  const storageKey = "yep-anywhere-output-ui-webfont";
  await page.route("https://fonts.example/*.woff2", async (route) => {
    const style = route.request().url() === italicUrl ? "italic" : "normal";
    await route.fulfill({
      path: fileURLToPath(
        new URL(
          `../src/assets/fonts/source-serif-4/source-serif-4-latin-${style}.woff2`,
          import.meta.url,
        ),
      ),
      contentType: "font/woff2",
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  });
  await page.setViewportSize({ width: 1200, height: 600 });
  await page.goto(`${baseURL}/settings/appearance`);
  // A selection saved before companion URLs existed.
  await page.evaluate(
    ({ source, storageKey }) => {
      localStorage.setItem("yep-anywhere-output-ui-font", "webfont");
      localStorage.setItem(
        storageKey,
        JSON.stringify({
          source,
          family: "normal",
          wdth: null,
          opszOffset: -2,
        }),
      );
    },
    { source, storageKey },
  );
  await page.reload();
  const openPicker = () =>
    page
      .getByRole("radiogroup", { name: "UI font", exact: true })
      .getByRole("radio", { name: /WebFont/ })
      .click();
  await openPicker();
  const picker = page.getByRole("dialog", { name: "Font URL or name" });
  const italic = picker.getByLabel("Italic font URL (optional)");
  await expect(italic).toBeEmpty();
  await expect(picker.getByText("no italic", { exact: true })).toBeVisible();
  await italic.pressSequentially(italicUrl);
  await expect(italic).toBeFocused();
  await expect(italic).toHaveValue(italicUrl);
  await italic.press("Enter");
  await expect(picker.getByText("italic", { exact: true })).toBeVisible();
  await expect(picker.getByText("bold", { exact: true })).toBeVisible();
  await expect(picker.getByText("var", { exact: true })).toBeVisible();
  await recordUiCapture(page, "webfont-italic-desktop");
  await italic.press("Escape");
  await page.getByRole("button", { name: "Checkpoint", exact: true }).click();
  await openPicker();
  await italic.fill("");
  await italic.press("Enter");
  await expect(picker.getByText("no italic", { exact: true })).toBeVisible();
  await italic.press("Escape");
  await page.getByRole("button", { name: "Revert", exact: true }).click();
  await openPicker();
  await expect(italic).toHaveValue(italicUrl);
  await expect(picker.getByText("italic", { exact: true })).toBeVisible();
  await page.goto(`${baseURL}/settings`);
  await page.getByRole("button", { name: "Save from this browser" }).click();
  await expect(
    page.getByText(/Settings saved to the server slot/),
  ).toBeVisible();
  await page.evaluate((key) => localStorage.removeItem(key), storageKey);
  await page.getByRole("button", { name: "Apply to this browser" }).click();
  await Promise.all([
    page.waitForEvent("load"),
    page
      .getByRole("button", { name: "Apply to this browser", exact: true })
      .last()
      .click(),
  ]);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`${baseURL}/settings/appearance`);
  await openPicker();
  await expect(italic).toHaveValue(italicUrl);
  await expect(picker.getByText("italic", { exact: true })).toBeVisible();
  await expect(
    picker.getByRole("textbox", { name: "Optical size offset (opsz)" }),
  ).toHaveValue("-2");
  const styles = await page.evaluate(async () => {
    const family = getComputedStyle(document.documentElement)
      .getPropertyValue("--font-ui")
      .split(",")[0];
    return Promise.all(
      ["normal", "italic"].map(async (style) =>
        (await document.fonts.load(`${style} 16px ${family}`)).map(
          (face) => face.style,
        ),
      ),
    );
  });
  expect(styles).toEqual([["normal"], ["italic"]]);
  await recordUiCapture(page, "webfont-italic-mobile");
  await italic.fill("");
  await italic.press("Enter");
  await expect(picker.getByText("no italic", { exact: true })).toBeVisible();
});
