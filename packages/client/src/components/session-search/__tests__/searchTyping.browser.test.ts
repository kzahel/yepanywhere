// @vitest-environment node

import { fileURLToPath } from "node:url";
import type { Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  describeTypingTargetMiss,
  typingAckLimitMs,
  typingAckTargetMs,
} from "../../../../e2e/support/typing-diagnostics";
import { createTestViteServer } from "../../../../e2e/support/vite-server";
import { launchTestChromium } from "../../../../test/launch-test-chromium";
// Loaded by the page below through Vite, not by this file.
import type {} from "./searchTyping.test-support";

const FIXTURE =
  "/src/components/session-search/__tests__/searchTyping.test-support.tsx";

let browser: Browser | undefined;
let vite: Awaited<ReturnType<typeof createTestViteServer>> | undefined;
let origin: string;
let html: string;

beforeAll(async () => {
  vite = await createTestViteServer({
    root: fileURLToPath(new URL("../../../../", import.meta.url)),
    server: { host: "127.0.0.1", port: 0 },
  });
  await vite.listen();
  const address = vite.httpServer?.address();
  if (!address || typeof address === "string")
    throw new Error("Missing search-typing Vite port");
  origin = `http://127.0.0.1:${address.port}`;
  html = await vite.transformIndexHtml(
    "/search-typing.html",
    `<!doctype html><title>Search typing</title><div id="root"></div>
    <script type="module">
      import { mountSearchTypingFixture } from "${FIXTURE}";
      mountSearchTypingFixture(document.getElementById("root"));
    </script>`,
  );
  browser = await launchTestChromium();
  // The cold Vite boot budget of FileResourceActions.module.browser.test.ts.
}, 30_000);

afterAll(async () => {
  // An open browser connection would hold Vite's HTTP server open.
  await browser?.close().catch(() => {});
  await vite?.close();
});

interface KeySample {
  ackMs: number;
  at: number;
  expected: string;
  actual: string;
  focused: boolean;
}

it("keeps every key within the typing target while turn matches stream in", async () => {
  const page = await browser!.newPage({
    viewport: { width: 1200, height: 800 },
  });
  try {
    await page.route(
      (url) =>
        url.pathname === "/search-typing.html" &&
        !url.searchParams.has("html-proxy"),
      (route) => route.fulfill({ contentType: "text/html", body: html }),
    );
    await page.goto(`${origin}/search-typing.html`);
    const search = page.getByRole("searchbox", { name: "Search sessions..." });
    await page.getByRole("checkbox", { name: /^User/ }).check();
    await page.getByRole("checkbox", { name: /^Ass\./ }).check();

    // A first needle whose matches keep arriving throughout the typing below.
    await search.pressSequentially("qu");
    await page
      .getByRole("button", { name: "Match menu" })
      .first()
      .waitFor({ timeout: 20_000 });

    const field = await search.elementHandle();
    await field!.evaluate((node) => {
      const input = node as HTMLInputElement;
      const samples: KeySample[] = [];
      Object.assign(window, { typingSamples: samples });
      let expected = input.value;
      input.addEventListener("keydown", (event) => {
        if (event.key.length !== 1) return;
        expected += event.key;
        const prefix = expected;
        const at = event.timeStamp;
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            samples.push({
              ackMs: performance.now() - at,
              at,
              expected: prefix,
              actual: input.value,
              focused: document.activeElement === input,
            }),
          ),
        );
      });
    });
    const rest = "asarneedle turn 1";
    for (const [index, key] of [...rest].entries()) {
      await page.keyboard.press(key === " " ? "Space" : key);
      // Pausing past the 120 ms needle debounce lets some prefixes start a
      // refining scan, so keys also land on cached-text refinement.
      await page.waitForTimeout(index % 4 === 3 ? 180 : 40);
    }
    await page.waitForFunction(
      (count) =>
        (window as unknown as { typingSamples: KeySample[] }).typingSamples
          .length === count,
      rest.length,
    );
    const { samples, batches } = await page.evaluate(() => ({
      samples: (window as unknown as { typingSamples: KeySample[] })
        .typingSamples,
      batches: window.searchBatches,
    }));

    const [first, last] = [samples[0]!.at, samples.at(-1)!.at];
    const during = batches.filter((at) => at > first && at < last).length;
    const maxAckMs = Math.max(...samples.map(({ ackMs }) => ackMs));
    const limitMs = typingAckLimitMs();
    const detail = `max ${describeTypingTargetMiss(maxAckMs, limitMs)}; ${during} batches while typing; keys ${JSON.stringify(
      samples.map(({ ackMs, at, actual }) => ({
        ackMs: Math.round(ackMs * 10) / 10,
        atMs: Math.round(at - first),
        actual,
      })),
    )}`;
    // Before the assertions, so a miss under the raised ceiling is logged too.
    if (maxAckMs > typingAckTargetMs)
      console.warn(`typing-target-miss: All Sessions search: ${detail}`);

    expect(await search.inputValue(), detail).toBe(`qu${rest}`);
    expect(
      await search.evaluate((node, original) => node === original, field),
    ).toBe(true);
    expect(samples.filter(({ focused }) => !focused)).toEqual([]);
    expect(
      samples.filter(({ actual, expected }) => !actual.startsWith(expected)),
    ).toEqual([]);

    expect(during, detail).toBeGreaterThan(samples.length);
    expect(maxAckMs, detail).toBeLessThanOrEqual(limitMs);
  } finally {
    await page.close();
  }
  // Loads the page's cold module graph through Vite, like the sibling above.
}, 60_000);
