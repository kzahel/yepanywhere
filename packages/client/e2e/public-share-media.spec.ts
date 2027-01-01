/**
 * Audio and video outside the shared project, played and saved by a real
 * browser from a live session share: over the relay, where the service worker
 * feeds the player ranges, and from the server itself.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import {
  configureRemoteAccess,
  disableRelay,
  disableRemoteAccess,
  e2ePaths,
  expect,
  test,
  waitForRelayStatus,
} from "./fixtures.js";
import { recordUiCapture } from "./support/ui-capture.js";

const RELAY_USERNAME = "e2e-share-media";
const SAMPLE_RATE = 48_000;
/** More than one relayed response may carry. */
const SECONDS = 200;

/** A silent 8-bit recording, whose size makes its length. */
function recording(): Buffer {
  const samples = SAMPLE_RATE * SECONDS;
  const file = Buffer.alloc(44 + samples, 128);
  file.write("RIFF", 0);
  file.writeUInt32LE(36 + samples, 4);
  file.write("WAVEfmt ", 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(SAMPLE_RATE, 24);
  file.writeUInt32LE(SAMPLE_RATE, 28);
  file.writeUInt16LE(1, 32);
  file.writeUInt16LE(8, 34);
  file.write("data", 36);
  file.writeUInt32LE(samples, 40);
  // Marks each second, so misplaced ranges cannot compare equal.
  for (let second = 0; second < SECONDS; second += 1)
    file[44 + second * SAMPLE_RATE] = second;
  return file;
}

const json = {
  "Content-Type": "application/json",
  "X-Yep-Anywhere": "true",
};

async function send(
  url: string,
  method: "POST" | "PUT",
  body: unknown,
): Promise<string> {
  const response = await fetch(url, {
    method,
    headers: json,
    body: JSON.stringify(body),
  });
  const text = await response.text();
  expect(response.ok, `${url}: ${response.status} ${text}`).toBe(true);
  return text;
}

/** Opens the linked recording, and plays from near its end. */
async function playNearEnd(page: Page, name: string): Promise<string> {
  await page.getByRole("link", { name }).click();
  const player = page.locator('[role="dialog"] audio');
  await expect
    .poll(() => player.evaluate((node: HTMLAudioElement) => node.duration), {
      timeout: 15_000,
    })
    .toBeCloseTo(SECONDS, 0);
  const position = SECONDS - 20;
  await player.evaluate(async (node: HTMLAudioElement, at) => {
    node.muted = true;
    node.currentTime = at;
    await node.play();
  }, position);
  await expect
    .poll(() => player.evaluate((node: HTMLAudioElement) => node.currentTime), {
      timeout: 15_000,
    })
    .toBeGreaterThan(position + 0.2);
  return await player.evaluate((node: HTMLAudioElement) => node.currentSrc);
}

async function expectDownload(page: Page, name: string, file: Buffer) {
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download" }).click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe(name);
  expect((await readFile(await download.path())).equals(file)).toBe(true);
}

test.describe("Media outside a shared session's project", () => {
  const name = "capture one.wav";
  const file = recording();
  const projectPath = join(e2ePaths.tempDir, "share-media-project");
  const outside = join(e2ePaths.tempDir, "share-media-captures");
  const sessionId = "share-media-session";
  const sessionDirectory = join(
    e2ePaths.claudeSessionsDir,
    hostname(),
    projectPath.replace(/\//g, "-"),
  );
  const sessionFile = join(sessionDirectory, `${sessionId}.jsonl`);
  let shareUrl: URL;
  let privateRequests: string[];

  test.beforeEach(async ({ baseURL, page, relayWsURL }) => {
    await configureRemoteAccess(baseURL, {
      username: RELAY_USERNAME,
      password: "share-media-password-123",
      relayUrl: relayWsURL,
    });
    await waitForRelayStatus(baseURL, "waiting");
    for (const directory of [projectPath, outside, sessionDirectory])
      await mkdir(directory, { recursive: true });
    await writeFile(join(outside, name), file);
    const timestamp = new Date().toISOString();
    await writeFile(
      sessionFile,
      [
        {
          type: "user",
          cwd: projectPath,
          message: { role: "user", content: "Record a run" },
          timestamp,
          uuid: "media-user",
        },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "text",
                text: `Here is the run: [${name}](<${join(outside, name)}>)`,
              },
            ],
          },
          timestamp,
          uuid: "media-assistant",
          parentUuid: "media-user",
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    await send(`${baseURL}/api/settings`, "PUT", { publicSharesEnabled: true });
    const projectId = Buffer.from(projectPath).toString("base64url");
    // Discovery may not have seen the file written a moment ago.
    await expect
      .poll(
        async () =>
          (
            await fetch(
              `${baseURL}/api/projects/${projectId}/sessions/${sessionId}/metadata`,
              { headers: json },
            )
          ).status,
        { timeout: 10_000 },
      )
      .toBe(200);
    const created = await send(`${baseURL}/api/public-shares`, "POST", {
      projectId,
      sessionId,
      mode: "live",
    });
    shareUrl = new URL((JSON.parse(created) as { url: string }).url);
    privateRequests = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/"))
        privateRequests.push(request.url());
    });
  });

  test.afterEach(async ({ baseURL }) => {
    await send(`${baseURL}/api/settings`, "PUT", {
      publicSharesEnabled: false,
    });
    await disableRelay(baseURL);
    await disableRemoteAccess(baseURL);
    await rm(sessionFile, { force: true });
    await rm(projectPath, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  test("plays by range and downloads over the relay", async ({
    page,
    remotePreviewURL,
  }) => {
    test.setTimeout(60_000);
    let relayedBytes = 0;
    page.on("websocket", (socket) =>
      socket.on("framereceived", ({ payload }) => {
        relayedBytes += payload.length;
      }),
    );
    await page.goto(
      new URL(
        `${shareUrl.pathname}${shareUrl.search}${shareUrl.hash}`,
        remotePreviewURL,
      ).href,
    );
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    const source = await playNearEnd(page, name);
    expect(new URL(source).pathname).toMatch(/\/__ya-page-media\//);
    // It started, and sought, without the whole file.
    expect(relayedBytes).toBeLessThan(file.length / 2);
    await recordUiCapture(page, "share-media-relay");
    await expectDownload(page, name, file);

    // The same file in the share's own file viewer, which has no server here.
    await page.goto(
      new URL(
        `${shareUrl.pathname}/file${shareUrl.search}&path=${encodeURIComponent(join(outside, name))}`,
        remotePreviewURL,
      ).href,
    );
    await expect(page.locator("[data-file-viewer] audio")).toHaveAttribute(
      "src",
      /\/__ya-page-media\//,
    );
    await expectDownload(page, name, file);
    expect(privateRequests).toEqual([]);
  });

  test("plays and downloads from the server without a relay", async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(60_000);
    await page.goto(new URL(shareUrl.pathname, baseURL).href);
    const source = new URL(await playNearEnd(page, name));
    expect(source.pathname).toBe(
      `/public-api/shares/${shareUrl.pathname.split("/").at(-1)}/files/raw`,
    );
    await expectDownload(page, name, file);

    // The same file in the share's own file viewer.
    await page.goto(
      new URL(
        `${shareUrl.pathname}/file?path=${encodeURIComponent(join(outside, name))}`,
        baseURL,
      ).href,
    );
    const player = page.locator("[data-file-viewer] audio");
    await expect(player).toHaveAttribute("src", /^\/public-api\/shares\//);
    await expectDownload(page, name, file);
    expect(privateRequests).toEqual([]);
  });
});
