import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test, type TestInfo } from "@playwright/test";
import { createTestViteServer } from "./support/vite-server";
import {
  startTypingDiagnostics,
  typingAckLimitMs,
} from "./support/typing-diagnostics";
import { presentUiCaptures, recordUiCapture } from "./support/ui-capture";
import { augmentPersistedSessionMessages } from "../../server/src/sessions/persisted-augments";
import type { Message } from "../../server/src/supervisor/types";

const url =
  "https://docs.cloud.google.com/appengine/docs/standard/testing-and-deploying-your-app?tab=go";
const marker = "\uE200cite\uE202turn553176search1\uE201";
const pdfPath = "/tmp/quarterly-reports/Q3 revenue summary.pdf";
const branch =
  "feature/provider-output/codex-assistant-directive-rendering-and-legacy-file-line-citations";
const prUrl = "https://github.com/example/reports/pull/42";
const directives = [
  'The report is ready. See :codex-file-citation{path="' +
    pdfPath +
    '" page_number=4 artifact_kind=pdf purpose=output}.',
  '::code-comment{title="[P1] Validate report totals" body="Check the **sum** before exporting the report." file="src/reports/export.ts" start=10 end=14}',
  ':codex-followup[Add **revenue charts**]{prompt="Generate a deck with updated revenue charts"}',
  '::git-stage{} ::git-commit{} ::git-push{branch="' + branch + '"}',
  "::git-create-pr{branch=main isDraft=true url=" + prUrl + "}",
  '::codex-inline-vis{file="revenue.html"}',
].join("\n\n");

let server: Awaited<ReturnType<typeof createTestViteServer>>;
let base: string;
let updates = 0;
test.beforeAll(async () => {
  server = await createTestViteServer({
    root: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    server: { host: "127.0.0.1" },
    plugins: [
      {
        name: "citation-fixture",
        configureServer(vite) {
          vite.middlewares.use("/citation-response", (req, res) => {
            const showDirectives = new URL(
              req.url ?? "/",
              "http://fixture",
            ).searchParams.has("directives");
            const answer = showDirectives
              ? directives
              : `We can reuse the **exact JAR**. App Engine may rebuild its runtime container during deployment. ${marker}`;
            const text = `${answer}\n\nUpdate ${++updates}.`;
            const messages: Message[] = [
              {
                uuid: "source",
                type: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "web",
                    content: `Test and deploy your application (${url})\n【turn553176search1】 [wordlim: 200] Snippet.`,
                  },
                ],
              },
              {
                uuid: "answer",
                type: "assistant",
                content: [{ type: "text", text }],
              },
            ];
            void augmentPersistedSessionMessages(
              messages,
              showDirectives
                ? {
                    projectFileLinks: {
                      projectId: "reports",
                      projectPath: "/tmp/report-project",
                      fileExists: (_absolute, relative) =>
                        relative === "src/reports/export.ts",
                    },
                  }
                : undefined,
            )
              .then(() => {
                res.setHeader("Content-Type", "application/json");
                res.end(
                  JSON.stringify({
                    text,
                    html: (messages[1]!.content as Array<{ _html: string }>)[0]!
                      ._html,
                  }),
                );
              })
              .catch((error) => {
                res.statusCode = 500;
                res.end(String(error));
              });
          });
        },
      },
    ],
  });
  await server.listen();
  base = server.resolvedUrls!.local[0]!;
});
test.afterAll(async () => {
  await server?.close();
  await presentUiCaptures();
});

test("citation links survive real rendering and concurrent updates without delaying sequential input", async ({
  page,
}, testInfo) => {
  // Two cold fixture boots and two paced typing runs took 9-14 s on CI
  // against the 15 s default; the per-key latency check below is unchanged.
  test.setTimeout(60_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const viewport of [
    { width: 1000, height: 600 },
    { width: 375, height: 812 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(`${base}e2e/fixtures/web-citations.html`);
    const answer = page.getByRole("region", { name: "Latest answer" });
    const link = answer.getByRole("link", { name: "[docs.cloud.google.com]" });
    await expect(link).toHaveAttribute("href", url);
    await expect(link).toHaveAttribute(
      "title",
      "Test and deploy your application",
    );
    await expect(
      page.getByText("Earlier response 199", { exact: true }),
    ).toBeAttached();
    await expectResponsiveTyping(
      page,
      testInfo,
      "web-citations",
      "Keep citations responsive",
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(link).toBeVisible();
    await recordUiCapture(page, `web-citations-${viewport.width}`);
  }
  await page.context().route(url, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<h1>Citation destination</h1>",
    }),
  );
  const followed = page
    .context()
    .waitForEvent("request", { predicate: (request) => request.url() === url });
  await page
    .getByRole("region", { name: "Latest answer" })
    .getByRole("link", { name: "[docs.cloud.google.com]" })
    .click();
  expect((await followed).url()).toBe(url);
  expect(errors).toEqual([]);
});

async function expectResponsiveTyping(
  page: Page,
  testInfo: TestInfo,
  label: string,
  typed: string,
) {
  const answer = page.getByRole("region", { name: "Latest answer" });
  const update = answer.getByText(/^Update \d+\.$/);
  const initialUpdate = await update.textContent();
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.focus();
  const recordTyping = await startTypingDiagnostics(composer);
  const samplesHandle = await composer.evaluateHandle((input) => {
    const samples: {
      value: string;
      ms: number;
      focused: boolean;
      update: string | null;
    }[] = [];
    input.addEventListener("keydown", (event) => {
      requestAnimationFrame(() =>
        requestAnimationFrame(() =>
          samples.push({
            value: (input as HTMLTextAreaElement).value,
            ms: performance.now() - event.timeStamp,
            focused: input === document.activeElement,
            update:
              document.querySelector(
                '[aria-label="Latest answer"] p:last-child',
              )?.textContent ?? null,
          }),
        ),
      );
    });
    return samples;
  });
  try {
    await page.keyboard.type(typed, { delay: 70 });
    await expect(composer).toHaveValue(typed);
    await expect(composer).toBeFocused();
    await expect
      .poll(() => samplesHandle.evaluate((samples) => samples.length))
      .toBe(typed.length);
    const samples = await samplesHandle.jsonValue();
    expect(samples.map((sample) => sample.value)).toEqual(
      [...typed].map((_, i) => typed.slice(0, i + 1)),
    );
    expect(samples.every((sample) => sample.focused)).toBe(true);
    expect(
      samples.some(
        (sample) => sample.update && sample.update !== initialUpdate,
      ),
    ).toBe(true);
    const max = Math.max(...samples.map((sample) => sample.ms));
    await recordTyping(
      testInfo,
      `${label}-${page.viewportSize()?.width ?? "unknown"}`,
      samples,
      max,
    );
    // Diagnostics above record 100 ms target misses; shared CI gates on the
    // documented ceiling.
    expect(max).toBeLessThan(typingAckLimitMs);
    console.log(
      `Citation typing ${page.viewportSize()?.width}: ${samples.length} keys, max ${max.toFixed(1)} ms`,
    );
  } finally {
    await samplesHandle.dispose();
  }
}

test("Codex directives keep file affordances and fit while the transcript updates", async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const viewport of [
    { width: 1000, height: 600, theme: "light" },
    { width: 375, height: 812, theme: "dark" },
  ] as const) {
    await page.setViewportSize(viewport);
    await page.goto(`${base}e2e/fixtures/web-citations.html?directives`);
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, viewport.theme);

    const answer = page.getByRole("region", { name: "Latest answer" });
    const pdf = answer.getByRole("link", {
      name: "Q3 revenue summary.pdf · p. 4",
    });
    await expect(pdf).toHaveAttribute(
      "href",
      "/api/local-file?path=" + encodeURIComponent(pdfPath),
    );
    await expect(pdf).toHaveAttribute("data-ya-path", pdfPath);
    await expect(pdf).toHaveAttribute("data-ya-resource", "local-file");
    await expect(pdf).toHaveAttribute("title", pdfPath + " · pdf · output");
    const card = answer.locator(".ya-directive-card");
    await expect(card.getByText("P1")).toBeVisible();
    await expect(card.getByText("Validate report totals")).toBeVisible();
    await expect(card.locator(".ya-directive-card__body strong")).toHaveText(
      "sum",
    );
    const location = card.getByRole("link", {
      name: "src/reports/export.ts:10-14",
    });
    await expect(location).toHaveAttribute(
      "href",
      "/projects/reports/file?path=src%2Freports%2Fexport.ts&line=10",
    );
    await expect(location).toHaveAttribute("data-ya-resource", "project-file");
    await expect(location).toHaveAttribute("data-ya-line", "10");
    await expect(answer.locator(".ya-directive-followup strong")).toHaveText(
      "revenue charts",
    );
    await expect(answer.locator(".ya-directive-chip--git")).toHaveCount(4);
    await expect(
      answer.getByRole("link", { name: "Opened draft pull request" }),
    ).toHaveAttribute("href", prUrl);
    await expect(
      answer.getByText("Visualization · revenue.html", { exact: true }),
    ).toBeVisible();
    await expect(answer).not.toContainText(
      /:codex-|::git-|::code-comment|Generate a deck/,
    );
    await expect(
      page.getByText("Earlier response 199", { exact: true }),
    ).toBeAttached();
    await expectResponsiveTyping(
      page,
      testInfo,
      "codex-directives",
      "Check the report totals",
    );
    for (const element of [page.locator("html"), answer, card]) {
      const { scrollWidth, clientWidth } = await element.evaluate((node) => ({
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await recordUiCapture(page, `codex-directives-${viewport.width}`);
  }
  expect(errors).toEqual([]);
});
