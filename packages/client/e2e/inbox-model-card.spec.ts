import { join } from "node:path";
import type {
  SessionProviderPhase,
  RemoteClientMessage,
} from "@yep-anywhere/shared";
import { decodeJsonFrame } from "@yep-anywhere/shared";
import { e2ePaths, expect, test } from "./fixtures.js";
import { readCollectionsOverRest } from "./support/managed-routes.js";
import {
  startTypingDiagnostics,
  typingAckLimitMs,
} from "./support/typing-diagnostics.js";
import { recordUiCapture } from "./support/ui-capture.js";
import type { InboxItem } from "../src/api/inbox.js";

test.use({ serviceWorkers: "block" });

test("Inbox keeps model cards and typing stable through activity and older-server responses", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const projectId = Buffer.from(join(e2ePaths.tempDir, "mockproject")).toString(
    "base64url",
  );
  const updatedAt = new Date(Date.now() - 120_000).toISOString();
  const waiting: SessionProviderPhase = {
    phase: "waiting",
    work: [
      {
        id: "tool",
        kind: "shell",
        label:
          "A very long running tool that must never push the model badge onto another line",
        startedAt: updatedAt,
        source: "tool",
      },
    ],
  };
  let providerPhase: SessionProviderPhase | undefined;
  let omitModels = false;
  let incomplete = false;
  let requests = 0;
  const listeners: Array<() => void> = [];
  await page.routeWebSocket("**/api/ws", (socket) => {
    const upstream = socket.connectToServer();
    socket.onMessage((message) => {
      const data =
        typeof message === "string"
          ? (JSON.parse(message) as RemoteClientMessage)
          : decodeJsonFrame<RemoteClientMessage>(message);
      if (data.type === "subscribe" && data.channel === "activity") {
        listeners.push(() =>
          socket.send(
            JSON.stringify({
              type: "event",
              subscriptionId: data.subscriptionId,
              eventType: "session-provider-phase-changed",
              eventId: `inbox-${Date.now()}-${Math.random()}`,
              data: {
                type: "session-provider-phase-changed",
                sessionId: "inbox-model-0",
                projectId,
                providerPhase: providerPhase ?? null,
                timestamp: new Date().toISOString(),
              },
            }),
          ),
        );
      }
      upstream.send(message);
    });
  });
  const item = (index: number): InboxItem => ({
    sessionId: `inbox-model-${index}`,
    projectId,
    projectName: "A long project name for Inbox layout",
    sessionTitle: `Inbox model fixture ${index}`,
    updatedAt,
    hasUnread: true,
    ...(index < 20 ? { activity: "in-turn", providerPhase } : {}),
    ...(!omitModels && index % 4 !== 2
      ? {
          modelConfig: {
            provider: index % 4 === 3 ? "claude" : "codex",
            model: index % 4 === 3 ? "claude-opus-5-5" : "gpt-6.1-sol",
            ...(index % 4 === 1
              ? {}
              : { thinking: { type: "enabled" }, effort: "high" }),
          },
        }
      : {}),
  });
  await readCollectionsOverRest(page);
  await page.route(/\/api\/inbox(?:\?|$)/, (route) => {
    requests++;
    return route.fulfill({
      json: {
        ...(incomplete
          ? {
              catalog: {
                catalogEpoch: "inbox-conflict-fixture",
                catalogGeneration: 1,
                complete: false,
                refreshing: false,
                refreshError:
                  "Some sessions could not be matched to their saved project folders.",
              },
            }
          : {}),
        active: incomplete
          ? [item(100), ...Array.from({ length: 19 }, (_, i) => item(i + 1))]
          : Array.from({ length: 20 }, (_, i) => item(i)),
        recentActivity: Array.from({ length: 20 }, (_, i) => item(i + 20)),
        unread8h: Array.from({ length: 20 }, (_, i) => item(i + 40)),
        unread24h: Array.from({ length: 20 }, (_, i) => item(i + 60)),
        needsAttention: Array.from({ length: 20 }, (_, i) => item(i + 80)),
      },
    });
  });
  await page.goto("/inbox");
  const main = page.getByRole("main");
  const cards = main.locator("[data-session-list-item--card]");
  const card = (index: number) =>
    cards.filter({
      has: page.getByText(`Inbox model fixture ${index}`, { exact: true }),
    });
  await expect(cards).toHaveCount(100);
  const refresh = async () => {
    const before = requests;
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect.poll(() => requests).toBeGreaterThan(before);
    await expect(
      page.getByRole("button", { name: "Refresh", exact: true }),
    ).toBeEnabled();
  };
  for (const viewport of [
    { width: 1000, height: 600 },
    { width: 375, height: 812 },
  ]) {
    await page.setViewportSize(viewport);
    await card(0).scrollIntoViewIfNeeded();
    await expect(
      card(0).locator("[data-provider-badge]:visible"),
    ).toHaveAccessibleName(/High/);
    await expect(
      card(1).locator("[data-provider-badge]:visible"),
    ).not.toHaveAccessibleName(/Off|Auto|High/);
    await expect(card(2).locator("[data-inbox-model]")).toHaveCount(0);
    await expect(
      card(3).locator("[data-provider-badge]:visible"),
    ).toHaveAccessibleName(/High/);
    const geometry = () =>
      card(0).evaluate((node) => {
        const row = node.getBoundingClientRect();
        const meta = node
          .querySelector("[data-inbox-session-meta]")!
          .getBoundingClientRect();
        const model = node
          .querySelector("[data-inbox-model]")!
          .getBoundingClientRect();
        return {
          rowHeight: row.height,
          metaHeight: meta.height,
          modelRight: model.right,
          modelTop: model.top - row.top,
          overflow: node.scrollWidth > node.clientWidth,
        };
      });
    providerPhase = undefined;
    await refresh();
    const before = await geometry();
    providerPhase = waiting;
    await refresh();
    await expect(card(0).locator("[data-provider-phase-pill]")).toBeVisible();
    expect(await geometry()).toEqual(before);
    expect(before.overflow).toBe(false);
    await card(0).scrollIntoViewIfNeeded();
    await recordUiCapture(page, `inbox-model-${viewport.width}`, viewport);
    providerPhase = undefined;
    await refresh();
    expect(await geometry()).toEqual(before);
  }

  incomplete = true;
  await refresh();
  const warning = page.getByText(
    "Some Inbox entries may be missing or out of date. You can still use the sessions shown. Refresh to check again.",
  );
  await expect(warning).toBeVisible();
  await expect(card(100)).toBeVisible();
  // Cached omissions remain clearly uncertain; healthy incoming rows still
  // appear even on a cold incomplete snapshot (also covered by the store test).
  for (const viewport of [
    { width: 1000, height: 600 },
    { width: 375, height: 812 },
  ]) {
    await page.setViewportSize(viewport);
    await warning.scrollIntoViewIfNeeded();
    await recordUiCapture(page, `inbox-incomplete-${viewport.width}`, viewport);
  }

  // A catalogue warning must not stop All Sessions from loading healthy rows
  // on later pages. Exercise its page-owned automatic pagination as well.
  const sessionsPage = await page.context().newPage();
  try {
    await readCollectionsOverRest(sessionsPage);
    await sessionsPage.route(/\/api\/sessions(?:\?|$)/, async (route) => {
      const requested = new URL(route.request().url());
      if (requested.searchParams.get("includeArchived") !== "true")
        return route.continue();
      const next = requested.searchParams.has("after");
      requested.searchParams.delete("after");
      requested.searchParams.delete("knownGeneration");
      requested.searchParams.set("limit", "2");
      const response = await route.fetch({ url: requested.href });
      const body = await response.json();
      await route.fulfill({
        json: {
          ...body,
          sessions: Array.from({ length: next ? 1 : 500 }, (_, index) => ({
            ...body.sessions[0],
            id: next ? "healthy-next-page" : `healthy-page-${index}`,
            title: next
              ? "Healthy session on the next page"
              : `Healthy session ${index}`,
            fullTitle: next
              ? "Healthy session on the next page"
              : `Healthy session ${index}`,
            customTitle: undefined,
            initialPrompt: undefined,
          })),
          hasMore: !next,
          catalog: {
            ...body.catalog,
            complete: false,
            refreshing: false,
            refreshError:
              "Some sessions could not be matched to their saved project folders.",
          },
        },
      });
    });
    await sessionsPage.goto("/sessions");
    await sessionsPage
      .getByRole("searchbox", { name: "Search sessions..." })
      .fill("Healthy session on the next page");
    await expect(
      sessionsPage.getByText("Healthy session on the next page", {
        exact: true,
      }),
    ).toBeVisible();
    const notice = sessionsPage.getByText(
      "Some sessions could not be matched to their saved project folders.",
      { exact: true },
    );
    for (const viewport of [
      { width: 1000, height: 600 },
      { width: 375, height: 812 },
    ]) {
      await sessionsPage.setViewportSize(viewport);
      await notice.scrollIntoViewIfNeeded();
      await recordUiCapture(
        sessionsPage,
        `sessions-incomplete-${viewport.width}`,
        viewport,
      );
    }
  } finally {
    await sessionsPage.close();
  }
  incomplete = false;
  await refresh();
  await expect(warning).toBeHidden();
  await expect(cards).toHaveCount(100);

  // Keep the full Inbox updating while typing in the ordinary composer.
  // This display adds no Inbox input of its own.
  listeners.length = 0;
  await page.goto(`/projects/${projectId}/sessions/mock-session-001`);
  const input = page.locator("textarea[data-composer-input]");
  await expect(input).toBeVisible();
  await input.focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  const limitMs = typingAckLimitMs();
  const recordTyping = await startTypingDiagnostics(input, { limitMs });
  await input.evaluate((node) => {
    const samples: Array<{
      expected: string;
      actual: string;
      focused: boolean;
      latency: number;
    }> = [];
    Object.assign(window, { inboxTypingSamples: samples });
    let expected = "";
    node.addEventListener("keydown", (event) => {
      if ((event as KeyboardEvent).key.length !== 1) return;
      expected += (event as KeyboardEvent).key;
      const prefix = expected;
      const start = event.timeStamp;
      requestAnimationFrame(() =>
        requestAnimationFrame(() =>
          samples.push({
            expected: prefix,
            actual: (node as HTMLTextAreaElement).value,
            focused: node.isConnected && document.activeElement === node,
            latency: performance.now() - start,
          }),
        ),
      );
    });
  });
  // Leave room for Inbox's 500 ms event debounce to publish each update.
  const timer = setInterval(() => {
    incomplete = !incomplete;
    providerPhase = providerPhase ? undefined : waiting;
    for (const emit of listeners) emit();
  }, 650);
  const text = "Keep every typed character";
  const beforeTypingRequests = requests;
  const readSamples = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            inboxTypingSamples: Array<{
              expected: string;
              actual: string;
              focused: boolean;
              latency: number;
            }>;
          }
        ).inboxTypingSamples,
    );
  try {
    // Dispatch every key without consulting the page: a renderer round trip
    // between keys would wait out, and so hide, a long task blocking it. The
    // pace leaves time for several Inbox updates to land while typing.
    await page.keyboard.type(text, { delay: 110 });
    await expect
      .poll(async () => (await readSamples()).length)
      .toBe(text.length);
    await expect(input).toHaveValue(text);
    const samples = await readSamples();
    const slowest = Math.max(...samples.map(({ latency }) => latency));
    await recordTyping(testInfo, "inbox-updates", samples, slowest);
    expect(samples).toHaveLength(text.length);
    for (const [index, sample] of samples.entries()) {
      expect(sample.expected).toBe(text.slice(0, index + 1));
      // A frame slower than the key interval may already show later keys.
      expect(sample.actual.startsWith(sample.expected)).toBe(true);
      expect(text.startsWith(sample.actual)).toBe(true);
      expect(sample.focused).toBe(true);
    }
    expect(slowest).toBeLessThan(limitMs);
    expect(requests).toBeGreaterThan(beforeTypingRequests);
  } finally {
    clearInterval(timer);
  }
  await page.goto("/inbox");
  omitModels = true;
  await refresh();
  await expect(main.locator("[data-inbox-model]")).toHaveCount(0);
});

test("Inbox cards wrap a long unbroken title inside a 320px phone", async ({
  page,
}) => {
  const projectId = Buffer.from(join(e2ePaths.tempDir, "mockproject")).toString(
    "base64url",
  );
  const title = `unbroken-${"x".repeat(160)}`;
  await readCollectionsOverRest(page);
  await page.route(/\/api\/inbox(?:\?|$)/, (route) =>
    route.fulfill({
      json: {
        needsAttention: [
          {
            sessionId: "inbox-unbroken-title",
            projectId,
            projectName: "A long project name for Inbox layout",
            sessionTitle: title,
            updatedAt: new Date().toISOString(),
            hasUnread: true,
            isStarred: true,
            pendingInputType: "tool-approval",
            modelConfig: { provider: "claude", model: "claude-opus-5-5" },
          },
        ],
        active: [],
        recentActivity: [],
        unread8h: [],
        unread24h: [],
      },
    }),
  );
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/inbox");
  const card = page
    .getByRole("main")
    .locator("[data-session-list-item--card]")
    .filter({ hasText: title });
  await expect(card).toHaveCount(1);
  const layout = await card.evaluate((node) => {
    const link = node.querySelector("[data-session-list-item__link]")!;
    return {
      cardOverflow: node.scrollWidth > node.clientWidth,
      linkOverflow: link.scrollWidth > link.clientWidth,
      cardRight: node.getBoundingClientRect().right,
      pageOverflow:
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    };
  });
  expect(layout).toEqual({
    cardOverflow: false,
    linkOverflow: false,
    cardRight: expect.any(Number),
    pageOverflow: false,
  });
  expect(layout.cardRight).toBeLessThanOrEqual(320);
});
