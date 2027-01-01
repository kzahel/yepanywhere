/**
 * Transcript videos in a real browser: streamed over the relay through the
 * service worker, loaded whole without one, and zoomed on a phone.
 */

import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page, Request } from "@playwright/test";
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

/**
 * Passes this page's relayed file bytes until `hold` of them have arrived, then
 * keeps back every later message, in order, until the test lets it through.
 */
async function holdRelayedBody(page: Page) {
  // Body chunks are far larger than any other message this page receives.
  const isChunk = (message: string | Buffer) => message.length > 64 * 1024;
  const held: (() => void)[] = [];
  let remaining = Number.POSITIVE_INFINITY;
  let heldChunks = 0;
  await page.routeWebSocket(/.*/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      const chunk = isChunk(message);
      const pass = () => {
        if (chunk) remaining -= message.length;
        socket.send(message);
      };
      if (remaining > 0 && held.length === 0) return pass();
      heldChunks += chunk ? 1 : 0;
      held.push(() => {
        heldChunks -= chunk ? 1 : 0;
        pass();
      });
    });
  });
  const pass = (count: number) => {
    for (const release of held.splice(0, count)) release();
  };
  return {
    hold: (bytes: number) => {
      remaining = bytes;
    },
    isHolding: () => heldChunks > 0,
    passOne: () => pass(1),
    release: () => {
      remaining = Number.POSITIVE_INFINITY;
      pass(held.length);
    },
  };
}

interface MediaRange {
  start: number;
  length: number;
  status: number;
}

/** The player's requests to the service worker, as the browser sees them. */
function watchMediaRequests(page: Page) {
  const ranges: MediaRange[] = [];
  const open = new Set<Request>();
  const isMedia = (request: Request) => request.url().includes("/__ya-media/");
  page.on("request", (request) => {
    if (isMedia(request)) open.add(request);
  });
  page.on("requestfinished", (request) => open.delete(request));
  page.on("requestfailed", (request) => open.delete(request));
  page.on("response", (response) => {
    if (!isMedia(response.request())) return;
    const [, start, end] =
      /^bytes (\d+)-(\d+)\//.exec(response.headers()["content-range"] ?? "") ??
      [];
    ranges.push({
      start: Number(start),
      length: Number(end) - Number(start) + 1,
      status: response.status(),
    });
  });
  return {
    expectBoundedRanges: () => {
      expect(ranges.length).toBeGreaterThan(0);
      for (const { length, status } of ranges) {
        expect(status).toBe(206);
        expect(length).toBeGreaterThan(0);
        expect(length).toBeLessThanOrEqual(MAX_RANGE_BYTES);
      }
    },
    openCount: () => open.size,
    ranges,
  };
}

/**
 * Records the ranges whose cancellation reaches the page, which relays them.
 * Call before the page loads; `cancelledRanges` reads the record.
 */
async function recordCancelledRanges(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const cancelled: string[] = [];
    Object.assign(window, { cancelledRanges: cancelled });
    const ranges = new WeakMap<MessagePort, string>();
    const onmessage = Object.getOwnPropertyDescriptor(
      MessagePort.prototype,
      "onmessage",
    );
    Object.defineProperty(MessagePort.prototype, "onmessage", {
      ...onmessage,
      set(this: MessagePort, handler: (event: MessageEvent) => void) {
        onmessage?.set?.call(this, (event: MessageEvent) => {
          const [requestPort] = event.ports;
          const range = ranges.get(this);
          if (event.data?.type === "request" && requestPort)
            ranges.set(requestPort, event.data.range);
          else if (event.data?.type === "cancel" && range)
            cancelled.push(range);
          handler.call(this, event);
        });
      },
    });
  });
}

function cancelledRanges(page: Page): Promise<string[]> {
  return page.evaluate(
    () => (window as unknown as { cancelledRanges: string[] }).cancelledRanges,
  );
}

/** Opens the clip over the relay and waits until it plays from a stream. */
async function openStreamedClip(page: Page): Promise<Locator> {
  const clip = page.getByRole("link", { name: "clip.webm" });
  await expect(clip).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(() =>
      page.evaluate(() => navigator.serviceWorker?.controller != null),
    )
    .toBe(true);
  await clip.click();
  const video = viewer(page).locator("video");
  await expect(video).toHaveAttribute("src", /\/__ya-media\//);
  await expect.poll(() => currentTime(video)).toBeGreaterThan(0);
  return video;
}

async function expectSettledSeek(video: Locator): Promise<void> {
  await expect
    .poll(() =>
      video.evaluate(
        (element: HTMLVideoElement) =>
          !element.seeking && element.readyState >= 2,
      ),
    )
    .toBe(true);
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
    const media = watchMediaRequests(page);
    await recordCancelledRanges(page);
    const session = await seedMediaSession(baseURL, "video-relay-stream");
    try {
      await openOverRelay(page, remotePreviewURL, relayWsURL, session.path);
      const bytesBefore = receivedBytes();
      const video = await openStreamedClip(page);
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
      await expectSettledSeek(video);
      expect(await currentTime(video)).toBeCloseTo(seekTarget, 0);
      expect(media.ranges.some(({ start }) => start > VIDEO.length * 0.8)).toBe(
        true,
      );
      media.expectBoundedRanges();
      expect(receivedBytes() - bytesBefore).toBeLessThan(VIDEO.length * 0.6);
      await recordUiCapture(page, "video-viewer-desktop");

      // Aborting a request stops its relayed transfer.
      const streamUrl = (await video.getAttribute("src")) ?? "";
      const abortedRange = "bytes=15728640-";
      const bytesBeforeAbort = receivedBytes();
      const abortClip = async ([url, range]: readonly [string, string]) => {
        const abort = new AbortController();
        const response = await fetch(url, {
          headers: { Range: range },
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
      };
      expect(
        await page.evaluate(abortClip, [streamUrl, abortedRange] as const),
      ).toBe("aborted");
      await expect.poll(() => cancelledRanges(page)).toContain(abortedRange);
      // The page sent that cancel to the server before it relays this, so what
      // the server had already sent of the aborted range is here by then.
      expect(
        await page.evaluate(
          async (url) =>
            (
              await (
                await fetch(url, { headers: { Range: "bytes=0-0" } })
              ).arrayBuffer()
            ).byteLength,
          streamUrl,
        ),
      ).toBe(1);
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

  test("keeps one stream through a rapid scrub and lands where it ends", async ({
    page,
    baseURL,
    remotePreviewURL,
    relayWsURL,
  }) => {
    test.setTimeout(60_000);
    const media = watchMediaRequests(page);
    const session = await seedMediaSession(baseURL, "video-relay-scrub");
    try {
      await openOverRelay(page, remotePreviewURL, relayWsURL, session.path);
      const video = await openStreamedClip(page);
      const streamUrl = await video.getAttribute("src");
      const slider = viewer(page).getByRole("slider", { name: "Seek" });
      const track = await slider.boundingBox();
      if (!track) throw new Error("The seek slider has no box to drag");
      const at = (fraction: number) =>
        [track.x + track.width * fraction, track.y + track.height / 2] as const;
      const seeks = await video.evaluateHandle((element) => {
        const counted = { count: 0 };
        element.addEventListener("seeking", () => {
          counted.count += 1;
        });
        return counted;
      });
      await page.mouse.move(...at(0.05));
      await page.mouse.down();
      for (const fraction of [0.95, 0.2, 0.8, 0.4, 0.7])
        await page.mouse.move(...at(fraction), { steps: 12 });
      await page.mouse.up();
      expect(
        await seeks.evaluate(({ count }: { count: number }) => count),
      ).toBeGreaterThan(5);

      // The clip plays on from wherever the last of those seeks put it.
      await expectSettledSeek(video);
      const landed = await currentTime(video);
      expect(landed).toBeGreaterThan(VIDEO_SECONDS * 0.65);
      expect(landed).toBeLessThan(VIDEO_SECONDS * 0.85);
      await expect.poll(() => currentTime(video)).toBeGreaterThan(landed);
      // Abandoned ranges ended, and none of them cost the viewer its stream.
      await expect.poll(media.openCount).toBeLessThanOrEqual(1);
      media.expectBoundedRanges();
      await expect(video).toHaveAttribute("src", streamUrl ?? "");
      await expect(viewer(page).getByRole("alert")).toHaveCount(0);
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
      const body = await holdRelayedBody(page);
      try {
        await openOverRelay(page, remotePreviewURL, relayWsURL, session.path);
        const clip = page.getByRole("link", { name: "clip.webm" });
        await expect(clip).toBeVisible({ timeout: 20_000 });
        body.hold(VIDEO.length * 0.4);
        await clip.click();
        const bar = viewer(page).getByRole("progressbar");
        await expect.poll(body.isHolding, { timeout: 30_000 }).toBe(true);
        // Updates are throttled, so the last bytes before the hold may not
        // show. Each later message arrives alone and reports the exact count.
        await expect
          .poll(async () => {
            body.passOne();
            return Number(await bar.getAttribute("aria-valuenow"));
          })
          .toBeGreaterThanOrEqual(40);
        expect(Number(await bar.getAttribute("aria-valuenow"))).toBeLessThan(
          60,
        );
        await expect(bar).toHaveAttribute(
          "aria-valuetext",
          /^\d+\.\d \/ \d+\.\d MB \(4\d%\)$/,
        );
        await expect(viewer(page).locator("video")).toHaveCount(0);
        await expectNoHorizontalOverflow(page);

        body.release();
        const video = viewer(page).locator("video");
        await expect(video).toHaveAttribute("src", /^blob:/, {
          timeout: 30_000,
        });
        await expect.poll(() => currentTime(video)).toBeGreaterThan(0);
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
      // Fingers that lift while moving start a fling, and Chromium spends the
      // next tap on stopping it. Rest them for longer than its velocity window.
      await page.waitForTimeout(100);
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
