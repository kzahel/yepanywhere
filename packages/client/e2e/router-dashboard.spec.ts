import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { presentUiCaptures, recordUiCapture } from "./support/ui-capture";
import { createTestViteServer } from "./support/vite-server";

let vite: Awaited<ReturnType<typeof createTestViteServer>>;
let origin: string;

test.beforeAll(async () => {
  vite = await createTestViteServer({
    root: resolve(import.meta.dirname, ".."),
    server: { port: 0, host: "127.0.0.1" },
  });
  await vite.listen();
  const address = vite.httpServer?.address();
  if (!address || typeof address === "string") {
    throw new Error("Missing fixture listener");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  try {
    await presentUiCaptures();
  } finally {
    await vite?.close();
  }
});

test("router dashboard renders multi-router tabs, pace meters, resets, activity filter, and desktop/phone layouts", async ({
  page,
}) => {
  const warnings: string[] = [];
  page.on("pageerror", (e) => warnings.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") warnings.push(m.text());
  });

  await page.setViewportSize({ width: 1000, height: 600 });
  await page.goto(`${origin}/e2e/fixtures/router-dashboard.html`);

  await expect(
    page.getByText("kyle@tom.fit", { exact: true }).first(),
  ).toBeVisible();
  await expect(
    page.getByText("kylejosephgraehl@gmail.com", { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByText("Weekly reset").first()).toBeVisible();
  await expect(
    page.getByText("gemini-4-neon", { exact: true }).first(),
  ).toBeVisible();
  await expect(
    page.getByText("claude-opus-5-5", { exact: true }).first(),
  ).toBeVisible();

  // Desktop 1000x600 capture
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await recordUiCapture(page, "router-dashboard-desktop-1000x600", {
    width: 1000,
    height: 600,
  });

  // Verify client scope filter switches to This server only
  await page.getByRole("radio", { name: "This server" }).click();
  await expect(
    page.getByText("gemini-4-neon", { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByText("claude-opus-5-5", { exact: true })).toHaveCount(
    0,
  );
  await page.getByRole("radio", { name: "All clients" }).click();
  await expect(
    page.getByText("claude-opus-5-5", { exact: true }).first(),
  ).toBeVisible();

  // Verify phone 375x812 layout has no horizontal overflow
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(
    page.getByText("kyle@tom.fit", { exact: true }).last(),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await recordUiCapture(page, "router-dashboard-phone-375x812", {
    width: 375,
    height: 812,
  });

  // Switch to second router tab (older router fallback without stream)
  await page.setViewportSize({ width: 1000, height: 600 });
  await page.getByRole("tab", { name: /Local AAR/ }).click();
  await expect(
    page.getByText("local-dev@example.com", { exact: true }).first(),
  ).toBeVisible();

  expect(warnings).toEqual([]);
});
