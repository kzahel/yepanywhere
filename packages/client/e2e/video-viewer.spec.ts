/**
 * Transcript videos in a real browser: streamed over the relay through the
 * service worker, loaded whole without one, and zoomed on a phone.
 */

import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";
import {
  configureRemoteAccess,
  disableRelay,
  disableRemoteAccess,
  e2ePaths,
  expect,
  test,
  waitForRelayStatus,
} from "./fixtures.js";
import {
  SYNTHETIC_WEBM_SIZE,
  syntheticWebm,
} from "./support/synthetic-webm.js";
import { recordUiCapture } from "./support/ui-capture.js";

const RELAY_USERNAME = "e2e-video-viewer";
const RELAY_PASSWORD = "video-viewer-password-123";
const PHONE = { width: 375, height: 812 };
const MAX_RANGE_BYTES = 2 * 1024 * 1024;
const VIDEO_SECONDS = 60;
const VIDEO = syntheticWebm({
  seconds: VIDEO_SECONDS,
  bytesPerSecond: 512 * 1024,
});
const SESSION_ID = "video-viewer-session";

interface MediaSession {
  path: string;
  remove: () => Promise<void>;
}

/** A transcript that links an image, a video and another image, in order. */
async function seedMediaSession(
  baseURL: string,
  name: string,
): Promise<MediaSession> {
  const projectPath = join(e2ePaths.tempDir, name);
  const projectId = Buffer.from(projectPath).toString("base64url");
  const sessionId = `${SESSION_ID}-${name}`;
  const sessionDirectory = join(
    e2ePaths.claudeSessionsDir,
    hostname(),
    projectPath.replace(/\//g, "-"),
  );
  const timestamp = new Date().toISOString();
  const remove = async () => {
    await rm(sessionDirectory, { force: true, recursive: true });
    await rm(projectPath, { force: true, recursive: true });
  };
  await mkdir(projectPath, { recursive: true });
  await mkdir(sessionDirectory, { recursive: true });
  const icon = fileURLToPath(
    new URL("../public/icon-512.png", import.meta.url),
  );
  await copyFile(icon, join(projectPath, "before.png"));
  await copyFile(icon, join(projectPath, "after.png"));
  await writeFile(join(projectPath, "clip.webm"), VIDEO);
  const link = (file: string) => `[${file}](${join(projectPath, file)})`;
  await writeFile(
    join(sessionDirectory, `${sessionId}.jsonl`),
    [
      {
        type: "user",
        cwd: projectPath,
        message: { role: "user", content: "show the recordings" },
        timestamp,
        uuid: `${name}-user`,
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "text",
              text: ["before.png", "clip.webm", "after.png"]
                .map(link)
                .join("\n\n"),
            },
          ],
        },
        timestamp,
        uuid: `${name}-assistant`,
        parentUuid: `${name}-user`,
      },
    ]
      .map((message) => JSON.stringify(message))
      .join("\n"),
  );
  await expect
    .poll(
      async () =>
        (
          await fetch(
            `${baseURL}/api/projects/${projectId}/sessions/${sessionId}`,
            { headers: { "X-Yep-Anywhere": "true" } },
          )
        ).status,
      { timeout: 10_000 },
    )
    .toBe(200);
  return { path: `projects/${projectId}/sessions/${sessionId}`, remove };
}

async function openOverRelay(
  page: Page,
  remotePreviewURL: string,
  relayWsURL: string,
  path: string,
): Promise<void> {
  await page.goto(remotePreviewURL);
  await page.getByTestId("relay-mode-button").click();
  await page.getByTestId("relay-username-input").fill(RELAY_USERNAME);
  await page.getByTestId("srp-password-input").fill(RELAY_PASSWORD);
  await page.getByText("Show Advanced Options").click();
  await page.getByTestId("custom-relay-url-input").fill(relayWsURL);
  await page.getByTestId("login-button").click();
  await expect(page.getByTestId("relay-login-form")).not.toBeVisible({
    timeout: 15_000,
  });
  await page.goto(`${remotePreviewURL}/-/relay/${RELAY_USERNAME}/${path}`);
}

/** Bytes this page has received over its websockets so far. */
function countReceivedBytes(page: Page): () => number {
  let received = 0;
  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") received += payload.byteLength;
    });
  });
  return () => received;
}

function viewer(page: Page): Locator {
  return page.getByRole("dialog");
}

function currentTime(video: Locator): Promise<number> {
  return video.evaluate((element: HTMLVideoElement) => element.currentTime);
}

async function seekTo(page: Page, seconds: number): Promise<void> {
  // React tracks the value property, so assign through the prototype's setter.
  await viewer(page)
    .getByRole("slider", { name: "Seek" })
    .evaluate((slider: HTMLInputElement, value) => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(slider, String(value));
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    }, seconds);
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]');
    return {
      page: document.documentElement.scrollWidth - window.innerWidth,
      dialog: dialog ? dialog.scrollWidth - dialog.clientWidth : null,
      outside: [...(dialog?.querySelectorAll("a, button, input, output") ?? [])]
        .map((element) => element.getBoundingClientRect())
        .filter(
          ({ left, right, width }) =>
            width > 0 && (left < -0.5 || right > window.innerWidth + 0.5),
        ).length,
    };
  });
  expect(overflow).toEqual({ page: 0, dialog: 0, outside: 0 });
}

test.describe("transcript video over the relay", () => {
  test.beforeEach(async ({ baseURL, relayWsURL }) => {
    await configureRemoteAccess(baseURL, {
      username: RELAY_USERNAME,
      password: RELAY_PASSWORD,
      relayUrl: relayWsURL,
    });
    await waitForRelayStatus(baseURL, "waiting", 15_000);
  });

  test.afterEach(async ({ baseURL }) => {
    await disableRelay(baseURL);
    await disableRemoteAccess(baseURL);
  });

  test("streams bounded ranges, seeks without the bytes between, and steps through the slideshow", async ({
    page,
    baseURL,
    remotePreviewURL,
    relayWsURL,
  }) => {
    test.setTimeout(60_000);
    const receivedBytes = countReceivedBytes(page);
    const ranges: { start: number; length: number; status: number }[] = [];
    page.on("response", (response) => {
      if (!response.url().includes("/__ya-media/")) return;
      const [, start, end] =
        /^bytes (\d+)-(\d+)\//.exec(
          response.headers()["content-range"] ?? "",
        ) ?? [];
      ranges.push({
        start: Number(start),
        length: Number(end) - Number(start) + 1,
        status: response.status(),
      });
    });
    const session = await seedMediaSession(baseURL, "video-relay-stream");
    try {
      await openOverRelay(page, remotePreviewURL, relayWsURL, session.path);
      const clip = page.getByRole("link", { name: "clip.webm" });
      await expect(clip).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(() =>
          page.evaluate(() => navigator.serviceWorker?.controller != null),
        )
        .toBe(true);

      const bytesBefore = receivedBytes();
      await clip.click();
      const video = viewer(page).locator("video");
      await expect(video).toHaveAttribute("src", /\/__ya-media\//);
      await expect.poll(() => currentTime(video)).toBeGreaterThan(0);
      expect(
        await video.evaluate((element: HTMLVideoElement) => [
          element.videoWidth,
          element.videoHeight,
          element.duration,
        ]),
      ).toEqual([
        SYNTHETIC_WEBM_SIZE.width,
        SYNTHETIC_WEBM_SIZE.height,
        VIDEO_SECONDS,
      ]);

      // A seek near the end asks for that part of the file only.
      await viewer(page).getByRole("button", { name: "Pause" }).click();
      const seekTarget = VIDEO_SECONDS - 2;
      await seekTo(page, seekTarget);
      await expect
        .poll(() =>
          video.evaluate(
            (element: HTMLVideoElement) =>
              !element.seeking && element.readyState >= 2,
          ),
        )
        .toBe(true);
      expect(await currentTime(video)).toBeCloseTo(seekTarget, 0);
      expect(ranges.some(({ start }) => start > VIDEO.length * 0.8)).toBe(true);
      expect(ranges.every(({ status }) => status === 206)).toBe(true);
      expect(
        ranges.every(({ length }) => length > 0 && length <= MAX_RANGE_BYTES),
      ).toBe(true);
      expect(receivedBytes() - bytesBefore).toBeLessThan(VIDEO.length * 0.6);
      await recordUiCapture(page, "video-viewer-desktop");

      // Aborting a request stops its relayed transfer.
      const streamUrl = (await video.getAttribute("src")) ?? "";
      const bytesBeforeAbort = receivedBytes();
      const outcome = await page.evaluate(async (url) => {
        const abort = new AbortController();
        const response = await fetch(url, {
          headers: { Range: "bytes=15728640-" },
          signal: abort.signal,
        });
        const reader = response.body?.getReader();
        await reader?.read();
        // Keep reading, so that only the abort can stop the transfer.
        const drain = async () => {
          while (!(await reader?.read())?.done);
        };
        const drained = drain().then(
          () => "finished",
          () => "aborted",
        );
        abort.abort();
        return drained;
      }, streamUrl);
      expect(outcome).toBe("aborted");
      // Nothing waits for bytes that stop coming, so allow them time to arrive.
      await page.waitForTimeout(300);
      expect(receivedBytes() - bytesBeforeAbort).toBeLessThan(
        MAX_RANGE_BYTES * 0.75,
      );

      // Zoom controls act on the video as they do on an image.
      const zoomLevel = viewer(page).getByRole("toolbar").locator("output");
      await viewer(page).getByText("100%", { exact: true }).first().click();
      await expect(zoomLevel).toHaveText("100%");
      await viewer(page).getByRole("button", { name: "Zoom in" }).click();
      await expect(zoomLevel).toHaveText("125%");
      expect((await video.boundingBox())?.width).toBeCloseTo(
        SYNTHETIC_WEBM_SIZE.width * 1.25,
        0,
      );

      await page.keyboard.press("ArrowRight");
      await expect(
        viewer(page).getByRole("img", { name: "after.png" }),
      ).toBeVisible();
      await expect(video).toHaveCount(0);
      expect(
        await page.evaluate(
          async (url) => (await fetch(url)).status,
          streamUrl,
        ),
      ).toBe(404);
      await page.keyboard.press("ArrowLeft");
      await expect(video).toBeVisible();
      await page.keyboard.press("ArrowLeft");
      await expect(
        viewer(page).getByRole("img", { name: "before.png" }),
      ).toBeVisible();
    } finally {
      await session.remove();
    }
  });

  test.describe("without a service worker", () => {
    test.use({ serviceWorkers: "block", viewport: PHONE });

    test("loads the whole video with byte progress", async ({
      page,
      baseURL,
      remotePreviewURL,
      relayWsURL,
    }) => {
      test.setTimeout(60_000);
      const session = await seedMediaSession(baseURL, "video-relay-blob");
      try {
        await openOverRelay(page, remotePreviewURL, relayWsURL, session.path);
        const clip = page.getByRole("link", { name: "clip.webm" });
        await expect(clip).toBeVisible({ timeout: 20_000 });
        // The bar is on screen only briefly, so record every state it takes.
        await page.evaluate(() => {
          const seen: { text: string; value: number; overflow: number }[] = [];
          Object.assign(window, { seenProgress: seen });
          new MutationObserver(() => {
            const bar = document.querySelector('[role="progressbar"]');
            const value = Number(bar?.getAttribute("aria-valuenow") ?? 0);
            if (!bar || seen.at(-1)?.value === value) return;
            seen.push({
              text: bar.getAttribute("aria-valuetext") ?? "",
              value,
              overflow:
                document.documentElement.scrollWidth - window.innerWidth,
            });
          }).observe(document.body, {
            attributes: true,
            childList: true,
            subtree: true,
          });
        });
        await clip.click();
        const video = viewer(page).locator("video");
        await expect(video).toHaveAttribute("src", /^blob:/, {
          timeout: 30_000,
        });
        await expect.poll(() => currentTime(video)).toBeGreaterThan(0);

        const progress = await page.evaluate(
          () =>
            (
              window as unknown as {
                seenProgress: {
                  text: string;
                  value: number;
                  overflow: number;
                }[];
              }
            ).seenProgress,
        );
        expect(
          progress.filter(({ value }) => value > 0 && value < 100).length,
        ).toBeGreaterThan(1);
        expect(progress.every(({ overflow }) => overflow === 0)).toBe(true);
        await expectNoHorizontalOverflow(page);
      } finally {
        await session.remove();
      }
    });
  });
});

test.describe("transcript video on a phone", () => {
  test.use({ hasTouch: true, viewport: PHONE });

  test("pinches, fits and steps without overflowing", async ({
    page,
    baseURL,
  }) => {
    const session = await seedMediaSession(baseURL, "video-phone");
    try {
      await page.goto(`${baseURL}/${session.path}`);
      const first = page.getByRole("link", { name: "before.png" });
      await expect(first).toBeVisible({ timeout: 20_000 });
      await first.tap();
      await expect(
        viewer(page).getByRole("img", { name: "before.png" }),
      ).toBeVisible();
      await expectNoHorizontalOverflow(page);

      await viewer(page).getByRole("button", { name: "Next image" }).tap();
      const video = viewer(page).locator("video");
      await expect(video).toBeVisible();
      await expect.poll(() => currentTime(video)).toBeGreaterThan(0);
      await expectNoHorizontalOverflow(page);
      await recordUiCapture(page, "video-viewer-phone");

      const fitted = await video.boundingBox();
      if (!fitted) throw new Error("The video has no box to pinch");
      const center = {
        x: fitted.x + fitted.width / 2,
        y: fitted.y + fitted.height / 2,
      };
      const cdp = await page.context().newCDPSession(page);
      const touch = (
        type: "touchStart" | "touchMove" | "touchEnd",
        spread?: number,
      ) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints:
            spread === undefined
              ? []
              : [
                  { id: 1, x: center.x - spread, y: center.y },
                  { id: 2, x: center.x + spread, y: center.y },
                ],
        });
      await touch("touchStart", 40);
      await touch("touchMove", 60);
      await touch("touchMove", 80);
      await touch("touchEnd");
      await expect
        .poll(async () => (await video.boundingBox())?.width ?? 0)
        .toBeGreaterThan(fitted.width * 1.8);
      // The zoomed picture scrolls inside the stage; the page does not grow.
      await expectNoHorizontalOverflow(page);
      await recordUiCapture(page, "video-viewer-phone-zoomed");

      await viewer(page).getByText("Fit", { exact: true }).tap();
      await expect
        .poll(async () => (await video.boundingBox())?.width)
        .toBeCloseTo(fitted.width, 0);
      await viewer(page).getByRole("button", { name: "Next media" }).tap();
      await expect(
        viewer(page).getByRole("img", { name: "after.png" }),
      ).toBeVisible();
      await expectNoHorizontalOverflow(page);
    } finally {
      await session.remove();
    }
  });
});
