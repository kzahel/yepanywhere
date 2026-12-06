import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { e2ePaths, expect, test } from "./fixtures.js";
import { recordUiCapture } from "./support/ui-capture.js";

let projectId: string;
let projectPath: string;

test.beforeAll(() => {
  projectPath = join(e2ePaths.tempDir, "file-browser-project");
  projectId = Buffer.from(projectPath).toString("base64url");
});

test.describe("File browser", () => {
  test("keeps overhanging DuckDB headings inside both table edges", async ({
    page,
  }) => {
    test.skip(
      spawnSync("duckdb", ["-version"]).status !== 0,
      "Requires the optional DuckDB CLI",
    );
    const filename = "edge-headings.duckdb";
    execFileSync("duckdb", [
      join(projectPath, filename),
      "-c",
      `CREATE TABLE edges AS SELECT 'a' AS first_identifier, repeat('many words ',12) AS description, 'z' AS last_identifier`,
    ]);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/projects/${projectId}/file?path=${filename}`);
    const headers = page.getByRole("columnheader");
    await expect(headers).toHaveCount(3);
    const positions = await headers.evaluateAll((cells) =>
      cells.map((cell) => {
        const bounds = cell.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(cell.querySelector("strong")!);
        const label = range.getBoundingClientRect();
        return {
          left: label.left - bounds.left,
          right: label.right - bounds.right,
        };
      }),
    );
    expect(positions[0]!.left).toBeGreaterThanOrEqual(0);
    expect(positions[0]!.right).toBeGreaterThan(3);
    expect(positions[2]!.left).toBeLessThan(-3);
    expect(positions[2]!.right).toBeLessThanOrEqual(0);
    expect(positions[0]!.left + positions[0]!.right).toBeGreaterThan(0);
    expect(positions[2]!.left + positions[2]!.right).toBeLessThan(0);
    await recordUiCapture(page, "duckdb-edge-headings");
  });

  test("searches a DuckDB catalog by column across schemas", async ({
    page,
  }) => {
    test.skip(
      spawnSync("duckdb", ["-version"]).status !== 0,
      "Requires the optional DuckDB CLI",
    );
    const filename = "warehouse.duckdb";
    const tables = Array.from(
      { length: 60 },
      (_, i) => `CREATE TABLE inventory.stock_${i}(sku VARCHAR);`,
    );
    execFileSync("duckdb", [
      join(projectPath, filename),
      "-c",
      `
      CREATE SCHEMA inventory;
      CREATE TABLE main.orders(order_id BIGINT, city VARCHAR, units INTEGER);
      INSERT INTO main.orders VALUES (1042,'Portland',18),(1043,'Seattle',32),(1044,'Oakland',12),(1045,'Seattle',7),(1046,'Portland',24);
      CREATE TABLE inventory.orders(order_id BIGINT, ${Array.from({ length: 12 }, (_, i) => `metric_${i} INTEGER`).join(", ")}, warehouse_code VARCHAR);
      INSERT INTO inventory.orders(order_id, warehouse_code) SELECT i, CASE WHEN i=9 THEN 'North_9%' ELSE 'South' END FROM range(10) x(i);
      ${tables.join("\n")}
    `,
    ]);
    await page.goto(`/projects/${projectId}/file?path=${filename}`);
    const search = page.getByRole("searchbox", {
      name: "Search tables and columns",
    });
    await expect(page.getByText("62 tables", { exact: true })).toBeVisible();
    const list = page
      .getByRole("button", { name: "inventory.orders", exact: true })
      .locator("..");
    const entries = list.getByRole("button");
    await expect(entries).toHaveCount(62);
    await expect(entries.nth(0)).toHaveAccessibleName("inventory.orders");
    await expect(entries.nth(1)).toHaveAccessibleName("main.orders");
    await entries.last().scrollIntoViewIfNeeded();
    expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await expect(search).toBeInViewport();
    await search.focus();
    let typed = "";
    for (const ch of "warehouse") {
      typed += ch;
      await search.press(ch);
      await expect(search).toHaveValue(typed, { timeout: 100 });
    }
    await expect(search).toBeFocused();
    await expect(page.getByText("1 of 62 tables")).toBeVisible();
    await page
      .getByRole("button", { name: "inventory.orders", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "inventory.orders" }),
    ).toHaveAttribute("aria-current", "true");
    const sample = page.getByRole("table");
    await expect(sample.locator("tbody tr")).toHaveCount(5);
    const baseFont = await sample.evaluate(
      (el) => getComputedStyle(el).fontSize,
    );
    await page.getByRole("button", { name: "Zoom sample in" }).click();
    await expect(sample).not.toHaveCSS("font-size", baseFont);
    await sample.dispatchEvent("wheel", { ctrlKey: true, deltaY: 100 });
    await expect(sample).toHaveCSS("font-size", baseFont);
    await page
      .getByRole("combobox", { name: "Column to search" })
      .selectOption("warehouse_code");
    const value = page.getByRole("searchbox", {
      name: "Find text in this column",
    });
    await value.pressSequentially("north_9%");
    await expect(value).toHaveValue("north_9%");
    await value.press("Enter");
    await expect(sample.getByRole("cell", { name: "North_9%" })).toBeVisible();
    await expect(sample.locator("tbody tr")).toHaveCount(1);
    await expect(
      page.getByText("Showing 1 matching row · 12 of 14 columns"),
    ).toBeVisible();
    await search.fill("orders");
    const selected = page.getByRole("button", {
      name: "main.orders",
      exact: true,
    });
    await selected.click();
    await expect(selected).toHaveAttribute("aria-current", "true");
    await expect(selected).toHaveCSS(
      "font-family",
      await page
        .locator("body")
        .evaluate((body) => getComputedStyle(body).fontFamily),
    );
    await expect(sample.getByRole("cell", { name: "1042" })).toBeVisible();
    await search.fill("");
    await expect(entries).toHaveCount(62);
    await page.setViewportSize({ width: 375, height: 812 });
    const picker = page.getByRole("combobox", { name: "Choose a table" });
    await picker.selectOption(JSON.stringify(["inventory", "orders"]));
    await expect(
      page.getByText("3 sample rows", { exact: true }),
    ).toBeVisible();
    expect(await sample.count()).toBeGreaterThan(1);
    await page.setViewportSize({ width: 375, height: 390 });
    await expect(page.getByText("1 sample row", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Show fewer sample rows" }),
    ).toBeDisabled();
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(sample.first().getByRole("rowheader")).toHaveText([
      "1",
      "2",
      "3",
    ]);
    await expect(sample.last().getByRole("rowheader")).toHaveText([
      "1",
      "2",
      "3",
    ]);
    await page.getByRole("button", { name: "Show fewer sample rows" }).click();
    await expect(sample.first().getByRole("rowheader")).toHaveCount(2);
    await page.getByRole("button", { name: "Show more sample rows" }).click();
    await expect(sample.last().getByRole("rowheader")).toHaveCount(3);
    await picker.selectOption(JSON.stringify(["main", "orders"]));
    for (const viewport of [
      { width: 1200, height: 600 },
      { width: 375, height: 812 },
    ]) {
      await page.setViewportSize(viewport);
      if (viewport.width === 375) {
        await expect(
          page.getByRole("combobox", { name: "Choose a table" }),
        ).toHaveValue(JSON.stringify(["main", "orders"]));
      }
      await recordUiCapture(page, `duckdb-catalog-${viewport.width}`, viewport);
    }
    await page.goto("/settings/appearance");
    await page.getByRole("switch", { name: "DuckDB file previews" }).click();
    const disabledRequest = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname.endsWith("/files") &&
        url.searchParams.get("duckdbPreview") === "off"
      );
    });
    await page.goto(`/projects/${projectId}/file?path=${filename}`);
    expect(await (await disabledRequest).json()).not.toHaveProperty(
      "duckdbTables",
    );
    await expect(page.locator("[data-file-viewer-binary]")).toBeVisible();
  });

  test("previews large HTML without an artifact service", async ({ page }) => {
    const filename =
      "research/pii/frontier/papers/multilingual-pii-redaction/_build/paper-canvas.html";
    await mkdir(dirname(join(projectPath, filename)), { recursive: true });
    await writeFile(
      join(projectPath, filename),
      `<!doctype html><html><body><h1>Large paper</h1><!--${"x".repeat(3 * 1024 * 1024)}--><p>End of complete document</p></body></html>`,
    );
    let artifactRequests = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/artifacts") {
        artifactRequests += 1;
      }
    });
    await page.goto(`/projects/${projectId}/file?path=${filename}`);
    const frame = page.frameLocator('iframe[aria-label="paper-canvas.html"]');
    await expect(
      frame.getByRole("heading", { name: "Large paper" }),
    ).toBeVisible();
    await expect(frame.getByText("End of complete document")).toBeVisible();
    await expect(
      page.locator('iframe[aria-label="paper-canvas.html"]'),
    ).toHaveAttribute("sandbox", "allow-same-origin");
    expect(artifactRequests).toBe(0);
    await expect(
      page.getByRole("button", { name: "Edit mode", exact: true }),
    ).toBeVisible();
    for (const viewport of [
      { width: 1000, height: 600 },
      { width: 865, height: 600 },
      { width: 375, height: 812 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(frame.getByText("End of complete document")).toBeVisible();
      const header = page.locator("[data-file-viewer-header]");
      const path = header.locator("[data-file-viewer-path]");
      await expect(path).toHaveText(filename);
      if (viewport.width <= 865) {
        const [pathBox, controlsBox] = await Promise.all([
          path.boundingBox(),
          header.locator("[data-file-viewer-actions]").boundingBox(),
        ]);
        expect(pathBox).not.toBeNull();
        expect(controlsBox).not.toBeNull();
        expect(pathBox!.y + pathBox!.height).toBeLessThanOrEqual(
          controlsBox!.y,
        );
      }
      if (viewport.width === 375) {
        // The action row must stay compact beneath the wrapped path.
        const controlsBox = await header
          .locator("[data-file-viewer-actions]")
          .boundingBox();
        expect(controlsBox!.height).toBeLessThan(100);
      }
      await recordUiCapture(page, `large-html-${viewport.width}`, viewport);
    }
  });

  test("downloads active project documents instead of executing them", async ({
    baseURL,
    page,
    request,
  }) => {
    const activeDocuments = [
      {
        filename: "hostile.html",
        url: `/api/projects/${projectId}/files/raw?path=hostile.html`,
      },
      {
        filename: "hostile.svg",
        url: `/api/projects/${projectId}/files/raw?path=hostile.svg`,
      },
      {
        filename: "hostile.html",
        url: `/api/local-file?path=${encodeURIComponent(join(projectPath, "hostile.html"))}`,
      },
    ];

    const linkPage = new URL("/__e2e__/download-link", baseURL);
    await page.route(linkPage.href, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><a id="active-file">Open active file</a>',
      }),
    );
    await page.goto(linkPage.href);

    for (const { filename, url } of activeDocuments) {
      const response = await request.get(url);
      expect(response.ok()).toBe(true);
      expect(response.headers()["content-disposition"]).toContain("attachment");
      expect(response.headers()["content-security-policy"]).toContain(
        "script-src 'none'",
      );

      const link = page.locator("#active-file");
      await link.evaluate(
        (element, href) => element.setAttribute("href", href),
        url,
      );
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        link.click(),
      ]);
      expect(download.suggestedFilename()).toBe(filename);
      await expect(page).not.toHaveTitle("EXECUTED");
    }
  });
});
