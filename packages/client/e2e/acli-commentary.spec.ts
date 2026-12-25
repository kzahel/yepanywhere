import { createServer, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { createTestViteServer as createViteServer } from "./support/vite-server";
import { recordUiCapture } from "./support/ui-capture";
import { createToolCommentaryRoutes } from "../../server/src/routes/tool-commentary";
import type { ProjectScanner } from "../../server/src/projects/scanner";

// Each test file boots its own cold server; on CI the first page can take
// over 10 s to load, leaving little of the 15 s default for the test itself.
test.setTimeout(60_000);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverRequire = createRequire(join(root, "../server/package.json"));
const { getRequestListener } = serverRequire("@hono/node-server");
let vite: Awaited<ReturnType<typeof createViteServer>>;
let listener: ReturnType<typeof createServer>;
let directory: string;
let base: string;
let requests = 0;

// An 8x8 PNG standing in for a producer's captures.
const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4Y2yMFTEMLQkACspMgdVP2G4AAAAASUVORK5CYII=",
  "base64",
);
const note = (text: string) => ({ _acli: { commentary: [{ text }] } });

test.beforeAll(async () => {
  // The file-level limit does not reach hooks, and this one boots a cold
  // Vite server.
  test.setTimeout(60_000);
  directory = await realpath(await mkdtemp(join(tmpdir(), "ya-commentary-")));
  await writeFile(join(directory, "report.md"), "# Result");
  const captures = ["desktop", "phone"].map((name) =>
    join(directory, `${name}.png`),
  );
  for (const path of captures) await writeFile(path, image);
  const projectId = toUrlProjectId(directory);
  const output = {
    stdout: [
      note("The report is ready. **Three checks passed.**"),
      {
        checks: [
          {
            name: "Links",
            status: "passed",
            ...note("[Report](./report.md) links resolve in this project."),
          },
          {
            name: "Math",
            status: "passed",
            ...note("The score is \\(x^2 + y^2 = 25\\)."),
          },
        ],
      },
      note(
        `| desktop | phone |\n| --- | --- |\n| ![desktop](${captures[0]}) | ![phone](${captures[1]}) |`,
      ),
    ]
      .map((value) => JSON.stringify(value))
      .join("\n"),
    stderr: "# acli: 1 +commentary\n",
  };
  const routes = createToolCommentaryRoutes({
    scanner: {
      getProject: async (id: string) =>
        id === projectId ? { path: directory } : null,
    } as ProjectScanner,
  });
  const handle = getRequestListener(routes.fetch);
  const sendJson = (res: ServerResponse, body: object) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(body));
  };
  listener = createServer((req, res) => {
    if (req.url?.startsWith("/api/projects/")) {
      requests++;
      req.url = req.url.slice("/api/projects".length);
      void handle(req, res);
    } else if (req.url?.startsWith("/api/local-image?")) {
      const path = new URL(req.url, "http://fixture").searchParams.get("path");
      const known = path !== null && captures.includes(path);
      res.statusCode = known ? 200 : 404;
      res.setHeader("Content-Type", "image/png");
      res.end(known ? image : undefined);
    } else if (req.url?.startsWith("/api/version")) {
      sendJson(res, { current: "0.8.2" });
    } else if (req.url?.startsWith("/api/fixture")) {
      sendJson(res, { projectId, ...output });
    } else vite.middlewares(req, res);
  });
  vite = await createViteServer({
    root,
    // Vite's socket shares this listener. In middleware mode it otherwise
    // takes one fixed port, which a second checkout's run would collide with.
    server: { middlewareMode: true, hmr: { server: listener }, watch: null },
    appType: "mpa",
  });
  await new Promise<void>((ready) => listener.listen(0, "127.0.0.1", ready));
  const address = listener.address();
  if (!address || typeof address === "string")
    throw new Error("Missing browser fixture port");
  base = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (listener) {
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      listener.close((error) => (error ? reject(error) : resolve())),
    );
  }
  if (vite) await vite.close();
  if (directory) await rm(directory, { recursive: true });
});

// Decoding, workflow composition and every encoding are unit and component
// contracts. This case joins the real render endpoint to a real layout.
test("renders through the endpoint and keeps context outside transcript geometry", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (["warning", "error"].includes(message.type()))
      errors.push(message.text());
  });
  await page.setViewportSize({ width: 1000, height: 600 });
  await page.goto(`${base}/e2e/fixtures/acli-commentary.html`);
  const openOutput = page.getByRole("button", { name: "Open tool output" });
  await expect(openOutput).toHaveCount(1, { timeout: 20_000 });
  await expect(page.locator(".katex")).toHaveCount(1);
  await expect(page.getByRole("link", { name: "Report" })).toBeVisible();

  // A producer's captures expand side by side in their table row.
  const toggles = page.getByRole("button", {
    name: "Expand image",
    exact: true,
  });
  await expect(toggles).toHaveCount(2);
  await toggles.first().click();
  await toggles.first().click();
  const images = page.locator("main img");
  await expect(images).toHaveCount(2);
  await expect
    .poll(() =>
      images.evaluateAll((elements) =>
        elements.every((item) => (item as HTMLImageElement).naturalWidth > 0),
      ),
    )
    .toBe(true);
  const desktop = (await images.nth(0).boundingBox())!;
  const phone = (await images.nth(1).boundingBox())!;
  expect(Math.abs(desktop.y - phone.y)).toBeLessThan(2);
  expect(desktop.x + desktop.width).toBeLessThanOrEqual(phone.x);
  await recordUiCapture(page, "acli-commentary-desktop");

  const main = page.locator("main");
  const before = await main.boundingBox();
  await page
    .getByRole("button", { name: "Show commentary context" })
    .first()
    .click();
  await expect(
    page.getByRole("dialog", { name: "Show commentary context" }),
  ).toContainText("Links");
  expect(await main.boundingBox()).toEqual(before);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(1000);
  await recordUiCapture(page, "acli-commentary-context-desktop");
  await page.getByRole("button", { name: "Close commentary context" }).click();

  await openOutput.click();
  await page.getByRole("button", { name: /minimize/i }).click();
  await expect(openOutput).toBeVisible();
  expect(requests).toBe(1);

  await page.evaluate(() =>
    localStorage.setItem("yep-anywhere-acli-commentary-enabled", "false"),
  );
  await page.reload();
  await expect(page.getByText("report --jsonl", { exact: true })).toBeVisible();
  await expect(openOutput).toHaveCount(0);
  expect(requests).toBe(1);
  expect(errors).toEqual([]);
});
