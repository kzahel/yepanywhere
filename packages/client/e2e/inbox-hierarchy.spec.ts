import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { RemoteClientMessage } from "@yep-anywhere/shared";
import { decodeJsonFrame } from "@yep-anywhere/shared";
import type { InboxItem, InboxResponse } from "../src/api/inbox.js";
import { e2ePaths, expect, test } from "./fixtures.js";
import { readCollectionsOverRest } from "./support/managed-routes.js";
import {
  startTypingDiagnostics,
  typingAckLimitMs,
} from "./support/typing-diagnostics.js";
import { recordUiCapture } from "./support/ui-capture.js";

test.use({ serviceWorkers: "block" });

const projectId = (name: string) =>
  Buffer.from(join(e2ePaths.tempDir, name)).toString("base64url");

const DESKTOP = { width: 1000, height: 600 };
const PHONE = { width: 375, height: 812 };
/** A seeded session, so following its link loads a real page. */
const WORKER = "mock-session-001";

/** Lowest contrast of the text matching `selector`, over what is behind it. */
async function lowestTextContrast(root: Locator, selector: string) {
  return root.evaluate((node, selector) => {
    const context = document
      .createElement("canvas")
      .getContext("2d", { willReadFrequently: true })!;
    const luminance = () => {
      const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data]
        .slice(0, 3)
        .map((value) => value / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const paint = (color: string) => {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
    };
    // A mark's own element has a background but no text.
    const texts = [...node.querySelectorAll(selector)].filter((element) =>
      [...element.childNodes].some(
        (child) => child.nodeType === Node.TEXT_NODE && child.nodeValue?.trim(),
      ),
    );
    if (texts.length === 0) throw new Error("no text to measure");
    const ratios = texts.map((element) => {
      const behind: Element[] = [];
      for (let e: Element | null = element; e; e = e.parentElement)
        behind.unshift(e);
      for (const e of behind) paint(getComputedStyle(e).backgroundColor);
      const background = luminance();
      paint(getComputedStyle(element).color);
      const text = luminance();
      return (
        (Math.max(text, background) + 0.05) /
        (Math.min(text, background) + 0.05)
      );
    });
    return Math.min(...ratios);
  }, selector);
}

/** Answers the page's activity subscriptions with an event of its own. */
async function routeActivity(page: Page) {
  const emitters: Array<() => void> = [];
  await page.routeWebSocket("**/api/ws", (socket) => {
    const upstream = socket.connectToServer();
    socket.onMessage((message) => {
      const data =
        typeof message === "string"
          ? (JSON.parse(message) as RemoteClientMessage)
          : decodeJsonFrame<RemoteClientMessage>(message);
      if (data.type === "subscribe" && data.channel === "activity") {
        emitters.push(() =>
          socket.send(
            JSON.stringify({
              type: "event",
              subscriptionId: data.subscriptionId,
              eventType: "session-provider-phase-changed",
              eventId: `inbox-${Date.now()}-${Math.random()}`,
              data: {
                type: "session-provider-phase-changed",
                sessionId: "worker",
                projectId: projectId("mockproject"),
                providerPhase: null,
                timestamp: new Date().toISOString(),
              },
            }),
          ),
        );
      }
      upstream.send(message);
    });
  });
  return () => {
    for (const emit of emitters) emit();
  };
}

test("Inbox groups children under an idle parent, remembers it, and filters by active project", async ({
  page,
}) => {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => {
    // The refused collection stream is this fixture's own 404.
    if (
      message.type() === "error" &&
      !message.location().url.includes("/api/activity/collections")
    )
      problems.push(message.text());
  });

  const main = projectId("mockproject");
  const other = projectId("other-project");
  const now = Date.now();
  const item = (
    sessionId: string,
    minutesAgo: number,
    extra: Partial<InboxItem> = {},
  ): InboxItem => ({
    sessionId,
    projectId: main,
    projectName: "mockproject",
    sessionTitle: `Title of ${sessionId}`,
    updatedAt: new Date(now - minutesAgo * 60_000).toISOString(),
    hasUnread: false,
    modelConfig: { provider: "claude", model: "claude-opus-5-6" },
    ...extra,
  });
  const inbox: InboxResponse = {
    needsAttention: [],
    active: [
      item(WORKER, 1, {
        createdBySessionId: "supervisor",
        activity: "in-turn",
        providerPhase: { phase: "generating" },
      }),
      item("tester", 2, {
        createdBySessionId: "supervisor",
        activity: "in-turn",
        modelConfig: { provider: "codex", model: "gpt-6.1-sol" },
        providerPhase: {
          phase: "waiting",
          work: [
            {
              id: "tool",
              kind: "shell",
              label: "pnpm test",
              startedAt: new Date(now - 120_000).toISOString(),
              source: "tool",
            },
          ],
        },
      }),
      item("standalone", 3, {
        projectId: other,
        projectName: "A second project with a long name",
        activity: "in-turn",
      }),
    ],
    recentActivity: [
      item("reviewer", 9, {
        createdBySessionId: "supervisor",
        hasUnread: true,
      }),
    ],
    unread8h: [],
    unread24h: [],
    parents: {
      supervisor: item("supervisor", 95, {
        sessionTitle:
          "Supervise the release and hand each reviewed slice to the next worker",
      }),
    },
    hiddenChildCounts: { supervisor: 12 },
  };
  await readCollectionsOverRest(page);
  await page.route(/\/api\/inbox(?:\?|$)/, (route) =>
    route.fulfill({ json: inbox }),
  );
  await page.setViewportSize(DESKTOP);
  await page.goto("/inbox");

  const content = page.getByRole("main");
  const cards = content.locator("[data-session-list-item--card]");
  const tree = content.locator('[data-inbox-tree="supervisor"]');
  const nested = tree.locator("[data-inbox-tree-child]");
  const layout = page.getByRole("radiogroup", { name: "Inbox layout" });
  const pills = page.getByRole("radiogroup", {
    name: "Filter by active project",
  });
  await expect(cards).toHaveCount(4);
  await expect(layout.getByRole("radio", { name: "Flat" })).toBeChecked();
  await expect(tree).toHaveCount(0);
  await recordUiCapture(page, "inbox-flat-1000", DESKTOP);

  await layout.getByRole("radio", { name: "Grouped" }).click();
  await expect(tree).toContainText("parent idle");
  await expect(tree).toContainText("1 generating");
  await expect(tree).toContainText("1 waiting");
  await expect(tree).toContainText("1 just finished");
  // The parent, the standalone session, and the finished child's Recent row.
  await expect(cards).toHaveCount(3);

  await page.reload();
  await expect(tree).toBeVisible();
  await expect(nested).toHaveCount(0);

  const disclosure = tree.getByRole("button", { name: /^Child sessions of/ });
  await disclosure.click();
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await expect(nested).toHaveCount(3);
  await expect(nested.nth(2)).toContainText("done · unread");
  await expect(tree).toContainText("12 other children not shown in Inbox");

  // Text stays readable in every theme; the status hues are on the marks.
  const theme = await page.evaluate(
    () => document.documentElement.dataset.theme,
  );
  for (const next of ["light", "dark", "verydark"]) {
    await page.evaluate((next) => {
      document.documentElement.dataset.theme = next;
    }, next);
    for (const pointer of [disclosure, nested.first(), layout]) {
      await pointer.hover();
      expect(
        await lowestTextContrast(
          tree,
          "[data-inbox-tree-toggle] span, [data-inbox-tree-child] > span, p",
        ),
        next,
      ).toBeGreaterThanOrEqual(4.5);
    }
  }
  await page.evaluate((theme) => {
    document.documentElement.dataset.theme = theme;
  }, theme);

  for (const viewport of [DESKTOP, PHONE]) {
    await page.setViewportSize(viewport);
    await tree.scrollIntoViewIfNeeded();
    const layoutFacts = await tree.evaluate((card) => {
      const rows = [...card.querySelectorAll("[data-inbox-tree-child]")];
      return {
        pageOverflow:
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
        cardOverflow: card.scrollWidth > card.clientWidth,
        rowsInside: rows.every(
          (row) =>
            row.getBoundingClientRect().right <=
            card.getBoundingClientRect().right,
        ),
        shortestRow: Math.min(
          ...rows.map((row) => row.getBoundingClientRect().height),
        ),
      };
    });
    expect(layoutFacts).toMatchObject({
      pageOverflow: false,
      cardOverflow: false,
      rowsInside: true,
    });
    if (viewport === PHONE)
      expect(layoutFacts.shortestRow).toBeGreaterThanOrEqual(40);
    await recordUiCapture(page, `inbox-grouped-${viewport.width}`, viewport);
  }

  await page.getByRole("button", { name: "Collapse all" }).click();
  await expect(nested).toHaveCount(0);
  await recordUiCapture(page, "inbox-grouped-collapsed-375", PHONE);
  await page.getByRole("button", { name: "Expand all" }).click();
  await expect(nested).toHaveCount(3);
  await page.setViewportSize(DESKTOP);

  await pills.getByRole("radio", { name: "A second project" }).click();
  await expect(page).toHaveURL(new RegExp(`project=${other}`));
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText("Title of standalone");
  await expect(tree).toHaveCount(0);
  await pills.getByRole("radio", { name: "All" }).click();
  await expect(tree).toBeVisible();

  await page.getByRole("button", { name: "Select", exact: true }).click();
  await expect(content.getByRole("checkbox")).toHaveCount(3);
  await recordUiCapture(page, "inbox-grouped-selecting-1000", DESKTOP);
  await page.getByRole("button", { name: "Done", exact: true }).click();

  await nested.first().click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${WORKER}$`));
  await expect(page.locator("textarea[data-composer-input]")).toBeVisible();
  expect(problems).toEqual([]);
});

test("Inbox keeps a rename and keyboard focus while live updates move the card", async ({
  page,
}, testInfo) => {
  const updatedAt = new Date(Date.now() - 60_000).toISOString();
  const item = (
    sessionId: string,
    extra: Partial<InboxItem> = {},
  ): InboxItem => ({
    sessionId,
    projectId: projectId("mockproject"),
    projectName: "mockproject",
    sessionTitle: `Title of ${sessionId}`,
    updatedAt,
    hasUnread: true,
    ...extra,
  });
  const running = { activity: "in-turn" } as const;
  const filler = (tier: string, count: number, extra = {}) =>
    Array.from({ length: count }, (_, i) => item(`${tier}-${i}`, extra));
  let asking = false;
  let reads = 0;
  const emit = await routeActivity(page);
  await readCollectionsOverRest(page);
  await page.route(/\/api\/inbox(?:\?|$)/, (route) => {
    reads++;
    const worker = { createdBySessionId: "supervisor" };
    return route.fulfill({
      json: {
        needsAttention: [
          ...filler("attention", 19, { pendingInputType: "user-question" }),
          ...(asking
            ? [item("worker", { ...worker, pendingInputType: "tool-approval" })]
            : []),
        ],
        active: [
          item("supervisor", running),
          ...filler("active", 18, running),
          ...(asking ? [] : [item("worker", { ...worker, ...running })]),
        ],
        recentActivity: filler("recent", 20),
        unread8h: filler("eight", 20),
        unread24h: filler("day", 20),
      } satisfies InboxResponse,
    });
  });
  const writes: string[] = [];
  await page.route("**/api/sessions/supervisor/**", (route) => {
    writes.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: { updated: true, marked: true } });
  });
  await page.setViewportSize(DESKTOP);
  await page.goto("/inbox");
  await page.getByRole("radio", { name: "Grouped" }).click();

  const section = (name: string) =>
    page
      .getByRole("main")
      .locator("section")
      .filter({ has: page.getByRole("heading", { name }) });
  const cardIn = (name: string) =>
    section(name).locator('[data-session-id="supervisor"]');
  const update = async (next: boolean) => {
    const before = reads;
    asking = next;
    emit();
    await expect.poll(() => reads).toBeGreaterThan(before);
  };
  const tree = page.locator('[data-inbox-tree="supervisor"]');

  await cardIn("Active")
    .getByRole("button", { name: "Session options" })
    .click();
  await page.getByRole("menuitem", { name: /Rename/ }).click();
  const input = page.getByRole("textbox", { name: "Session title" });
  await expect(input).toBeFocused();
  await input.evaluate((node) => Object.assign(window, { renameInput: node }));
  const attachTyping = await startTypingDiagnostics(input);
  const text = "Release supervisor for the week";
  const typingReads = reads;
  // Inbox debounces events by 500 ms; leave each update room to land.
  const timer = setInterval(() => {
    asking = !asking;
    emit();
  }, 650);
  try {
    // A later key must not overwrite the value sampled for this one.
    await page.keyboard.type(text, { delay: 110 });
  } finally {
    clearInterval(timer);
  }
  expect(reads).toBeGreaterThan(typingReads + 1);
  await update(true);
  await expect(tree).toContainText("1 needs input");
  await expect(input).toHaveValue(text);
  await expect(input).toBeFocused();
  await expect(cardIn("Active")).toHaveCount(1);
  const typed = await input.evaluate((node) => ({
    same: node === (window as unknown as { renameInput: Element }).renameInput,
    keys: (
      node as unknown as {
        typingDiagnostics: {
          keys: Array<{
            secondFrameMs: number;
            secondFrameValue: string;
            retained: boolean;
          }>;
        };
      }
    ).typingDiagnostics.keys,
  }));
  const maxMs = Math.max(...typed.keys.map((key) => key.secondFrameMs));
  await attachTyping(testInfo, "inbox-rename", typed.keys, maxMs);
  expect(typed.same).toBe(true);
  expect(typed.keys.map((key) => key.secondFrameValue)).toEqual(
    [...text].map((_, index) => text.slice(0, index + 1)),
  );
  expect(typed.keys.every((key) => key.retained)).toBe(true);
  expect(maxMs).toBeLessThanOrEqual(typingAckLimitMs());

  await page.keyboard.press("Enter");
  await expect(cardIn("Needs Attention")).toHaveCount(1);
  const link = page.locator(
    '[data-session-id="supervisor"] [data-session-list-item__link]',
  );
  await expect(link).toBeFocused();
  await update(false);
  await expect(cardIn("Active")).toHaveCount(1);
  await expect(link).toBeFocused();
  await page.keyboard.press("r");
  await page.keyboard.press("u");
  await expect.poll(() => writes).toHaveLength(3);
  expect(writes[0]).toMatch(/\/metadata$/);

  const disclosure = tree.getByRole("button", { name: /^Child sessions of/ });
  await disclosure.focus();
  await update(true);
  await expect(cardIn("Needs Attention")).toHaveCount(1);
  await expect(disclosure).toBeFocused();
});
