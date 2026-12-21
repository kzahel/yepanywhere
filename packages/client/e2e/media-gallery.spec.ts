import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { MediaGalleryItem } from "@yep-anywhere/shared/media-gallery";
import { e2ePaths, expect, test } from "./fixtures.js";
import { recordUiCapture } from "./support/ui-capture.js";

const sessionId = "transcript-specimen-001";
const pageSize = 48;
const labels = [
  "Release overview.svg",
  "Dependency map.svg",
  "Flow walkthrough.mp4",
  "Viewport measurements.svg",
];

function fixtureItems(projectId: string): MediaGalleryItem[] {
  return Array.from({ length: pageSize * 2 }, (_, index) => ({
    id: String(index),
    projectId,
    sessionId,
    provider: "claude",
    timestampMs: Date.now() - (index + 1) * 60_000,
    mediaKind: index % 12 === 2 ? "video" : "image",
    sourceKind:
      index % 3 === 0
        ? "attachment"
        : index % 3 === 1
          ? "tool_result"
          : "markdown_path",
    role: "assistant",
    label:
      labels[index] ??
      `Overview detail ${index}.${index % 12 === 2 ? "mp4" : "svg"}`,
    mimeType: index % 12 === 2 ? "video/mp4" : "image/svg+xml",
    width: 360,
    height: 225,
    messageId: "specimen-user-1",
    sessionTitle: "Release review",
    projectName: "Mock project",
  }));
}

function fixtureImage(index: number): string {
  const colors = ["#377c77", "#5d69a2", "#86547d", "#95652f"];
  const ink = colors[index % colors.length];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="225" viewBox="0 0 360 225">
    <rect width="360" height="225" fill="#eef1f5"/>
    <rect x="0" y="0" width="360" height="32" fill="#253041"/>
    <circle cx="17" cy="16" r="4" fill="#b8c4d1"/>
    <path d="M29 185H330M29 53V185" fill="none" stroke="#9eaab9" stroke-width="2"/>
    <path d="m39 167 39-30 44 12 40-49 43 25 37-55 42 14 39-39" fill="none" stroke="${ink}" stroke-width="5" stroke-linejoin="round"/>
    <path d="M29 200h56m12 0h42" stroke="#9eaab9" stroke-width="3"/>
  </svg>`;
}

async function serveGallery(
  page: Page,
  projectId: string,
  more?: Promise<void>,
) {
  const items = fixtureItems(projectId);
  const scopes: Array<{ project: string | null; session: string | null }> = [];
  await page.route("**/api/onboarding", (route) =>
    route.fulfill({ json: { complete: true } }),
  );
  await page.route(
    (url) => url.pathname === "/api/media",
    async (route) => {
      const params = new URL(route.request().url()).searchParams;
      scopes.push({
        project: params.get("projectId"),
        session: params.get("sessionId"),
      });
      const search = params.get("search")?.toLowerCase();
      const filtered = search
        ? items.filter((item) => item.label.toLowerCase().includes(search))
        : items;
      const cursor = params.has("cursor");
      if (cursor) await more;
      await route.fulfill({
        json: {
          items: cursor
            ? filtered.slice(pageSize)
            : filtered.slice(0, pageSize),
          nextCursor: !cursor && filtered.length > pageSize ? "older" : null,
          indexing: { inProgress: false, indexedSessions: 1, totalSessions: 1 },
        },
      });
    },
  );
  await page.route(/\/api\/media\/\d+\/(?:thumb|content)(?:\?|$)/, (route) => {
    const index = Number(new URL(route.request().url()).pathname.split("/")[3]);
    return route.fulfill({
      contentType: "image/svg+xml",
      body: fixtureImage(index),
    });
  });
  return scopes;
}

test("Media search acknowledges native keys while another results page arrives", async ({
  page,
}, testInfo) => {
  const projectId = Buffer.from(join(e2ePaths.tempDir, "mockproject")).toString(
    "base64url",
  );
  let releaseMore: () => void = () => {};
  const more = new Promise<void>((resolve) => {
    releaseMore = resolve;
  });
  await serveGallery(page, projectId, more);
  await page.setViewportSize({ width: 1000, height: 600 });
  try {
    await page.goto("/media");
    const gallery = page.getByRole("region", { name: "Media" });
    await expect(gallery.getByRole("listitem")).toHaveCount(pageSize);
    await expect(gallery.locator('img[src^="blob:"]').first()).toBeVisible();
    await recordUiCapture(page, "media-gallery-desktop");
    await gallery.getByRole("button", { name: "Load more" }).click();
    await expect(
      gallery.getByRole("button", { name: "Loading media…" }),
    ).toBeDisabled();

    const input = gallery.getByRole("searchbox", { name: "Search" });
    await input.focus();
    const field = await input.elementHandle();
    if (!field) throw new Error("Media search field unavailable");
    await field.evaluate((element) => {
      const input = element as HTMLInputElement & {
        samples: Array<{ value: string; ms: number; retained: boolean }>;
      };
      input.samples = [];
      input.addEventListener("keydown", (event) => {
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            input.samples.push({
              value: input.value,
              ms: performance.now() - event.timeStamp,
              retained: input.isConnected && document.activeElement === input,
            }),
          ),
        );
      });
    });
    const query = "overview";
    for (const [index, letter] of [...query].entries()) {
      if (index === 2) releaseMore();
      await page.keyboard.press(letter);
      await expect
        .poll(
          () =>
            field.evaluate(
              (element) =>
                (
                  element as HTMLInputElement & {
                    samples: Array<{ value: string }>;
                  }
                ).samples.at(-1)?.value,
            ),
          { intervals: [5, 10, 20] },
        )
        .toBe(query.slice(0, index + 1));
      if (index === 2) {
        await expect(gallery.getByRole("listitem")).toHaveCount(pageSize * 2);
      }
    }
    const samples = await field.evaluate(
      (element) =>
        (
          element as HTMLInputElement & {
            samples: Array<{ value: string; ms: number; retained: boolean }>;
          }
        ).samples,
    );
    expect(samples.map(({ value }) => value)).toEqual(
      [...query].map((_, i) => query.slice(0, i + 1)),
    );
    expect(samples.every(({ retained }) => retained)).toBe(true);
    const maxMs = Math.max(...samples.map(({ ms }) => ms));
    testInfo.annotations.push({
      type: "typing",
      description: `Max key acknowledgement ${maxMs.toFixed(1)} ms`,
    });
    console.log(
      `[media-gallery] ${samples.length} keys, max acknowledgement ${maxMs.toFixed(1)} ms`,
    );
    expect(maxMs).toBeLessThan(100);
    await expect(gallery.getByText("Dependency map.svg")).toHaveCount(0);
    await expect(input).toBeFocused();

    await page.setViewportSize({ width: 375, height: 812 });
    await input.clear();
    await expect(gallery.getByText("Dependency map.svg")).toBeVisible();
    await expect(gallery.locator('img[src^="blob:"]').first()).toBeVisible();
    await expect(
      gallery.getByRole("button", { name: /Video Flow walkthrough/ }),
    ).toBeVisible();
    expect(
      await gallery.evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
    await recordUiCapture(page, "media-gallery-phone");
  } finally {
    releaseMore();
  }
});

test("Project and session gallery entry points preserve their scopes", async ({
  page,
}) => {
  const projectId = Buffer.from(join(e2ePaths.tempDir, "mockproject")).toString(
    "base64url",
  );
  const scopes = await serveGallery(page, projectId);
  await page.setViewportSize({ width: 1000, height: 600 });
  await page.goto("/projects");
  const projectMedia = page.locator(`a[href="/projects/${projectId}/media"]`);
  await expect(projectMedia).toHaveText("Media");
  await recordUiCapture(page, "projects-media-desktop");
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(projectMedia).toBeVisible();
  await recordUiCapture(page, "projects-media-phone");
  await projectMedia.click();
  await expect(
    page.getByText("Release overview.svg", { exact: true }),
  ).toBeVisible();
  expect(scopes.at(-1)).toEqual({ project: projectId, session: null });

  await page.setViewportSize({ width: 1000, height: 600 });
  await page.goto(`/sessions?project=${projectId}`);
  const media = page
    .locator("[data-session-header]")
    .getByRole("link", { name: "Media", exact: true });
  await media.click();
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/media$`));
  await expect(
    page.getByText("Release overview.svg", { exact: true }),
  ).toBeVisible();
  expect(scopes.at(-1)).toEqual({ project: projectId, session: null });

  await page.goto(`/projects/${projectId}/sessions/${sessionId}`);
  await page.getByRole("button", { name: "Media", exact: true }).click();
  const gallery = page.getByRole("dialog", { name: "Media", exact: true });
  await expect(gallery).toBeVisible();
  await expect(
    gallery.getByText("Release overview.svg", { exact: true }),
  ).toBeVisible();
  expect(scopes.at(-1)).toEqual({ project: projectId, session: sessionId });
  await expect(gallery.locator('img[src^="blob:"]').first()).toBeVisible();
  await recordUiCapture(page, "media-gallery-session");
  await gallery.getByRole("button", { name: /Release overview/ }).click();
  await expect(
    page.getByRole("dialog", { name: "Release overview.svg" }),
  ).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(
    page.getByRole("dialog", { name: "Dependency map.svg" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(gallery).toBeVisible();
});
