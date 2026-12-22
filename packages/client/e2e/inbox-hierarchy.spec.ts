import { join } from "node:path";
import type { InboxItem, InboxResponse } from "../src/api/inbox.js";
import { e2ePaths, expect, test } from "./fixtures.js";
import { readCollectionsOverRest } from "./support/managed-routes.js";
import { recordUiCapture } from "./support/ui-capture.js";

test.use({ serviceWorkers: "block" });

const projectId = (name: string) =>
  Buffer.from(join(e2ePaths.tempDir, name)).toString("base64url");

const DESKTOP = { width: 1000, height: 600 };
const PHONE = { width: 375, height: 812 };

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
      item("worker", 1, {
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
  await expect(tree).toContainText("12 older completed children hidden");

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
  await expect(page).toHaveURL(/\/sessions\/worker$/);
  expect(problems).toEqual([]);
});
