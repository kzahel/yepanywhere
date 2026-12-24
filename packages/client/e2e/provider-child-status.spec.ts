import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import {
  ago,
  childWork,
  listSessionWithChildren,
  liveness,
  nativeChild,
  shellWork,
} from "./support/provider-child-fixtures.js";
import {
  openSessionPage,
  type SessionPageHarness,
  sessionId,
  twoTurns,
  typeEachKeyWithin100ms,
} from "./support/session-page-harness.js";
import { recordUiCapture } from "./support/ui-capture.js";

test.describe.configure({ mode: "parallel" });
test.use({ serviceWorkers: "block" });

const RETRY = "Check the retry path";
const SOCKET = "Trace the socket reset";

const rail = (page: Page) =>
  page.getByRole("button", { name: /^Subagents? \S/ });
const phaseBar = (page: Page) => page.locator("[data-composer-provider-phase]");

/** Records every text the collapsed rail shows, from the first paint on. */
const recordRailTexts = (page: Page) =>
  page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { railTexts: string[] }).railTexts = seen;
    new MutationObserver(() => {
      for (const button of document.querySelectorAll("button[aria-controls]")) {
        const text = button.textContent ?? "";
        if (text.startsWith("Subagent") && seen.at(-1) !== text)
          seen.push(text);
      }
    }).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
const railTexts = (page: Page) =>
  page.evaluate(() => (window as unknown as { railTexts: string[] }).railTexts);

/** Samples where the rail and the composer sit on every painted frame. */
const recordComposerLayout = (page: Page) =>
  page.evaluate(() => {
    const seen = new Set<string>();
    (window as unknown as { layouts: Set<string> }).layouts = seen;
    const sample = () => {
      const field = document.querySelector("[data-composer-input]");
      const summary = [
        ...document.querySelectorAll("button[aria-controls]"),
      ].find((button) => button.textContent?.startsWith("Subagent"));
      seen.add(
        [summary, field]
          .map((element) =>
            element ? Math.round(element.getBoundingClientRect().top) : "none",
          )
          .join(),
      );
      requestAnimationFrame(sample);
    };
    sample();
  });
const composerLayouts = (page: Page) =>
  page.evaluate(() => [
    ...(window as unknown as { layouts: Set<string> }).layouts,
  ]);

const report = (
  session: SessionPageHarness,
  snapshot: ReturnType<typeof liveness>,
) =>
  session.emit("status", {
    sessionId,
    state: snapshot.state,
    liveness: snapshot,
  });

/**
 * The process-list read count once page load has stopped adding to it. An
 * event during load schedules its read 500 ms later, so a longer quiet period
 * means none is pending.
 */
async function settledProcessReads(page: Page, reads: { processes: number }) {
  await expect.poll(() => reads.processes).toBeGreaterThan(0);
  let count = reads.processes;
  let since = Date.now();
  while (Date.now() - since < 750) {
    await page.waitForTimeout(50);
    if (reads.processes === count) continue;
    count = reads.processes;
    since = Date.now();
  }
  return count;
}

test("a child's end and a child outliving the turn show at once", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1000, height: 600 });
  await recordRailTexts(page);
  // Both have been silent for longer than the activity window.
  const providerChildren = [
    nativeChild("a1retry", RETRY, { status: "running", updatedAt: ago(400) }),
    nativeChild("a2socket", SOCKET, { status: "running", updatedAt: ago(400) }),
  ];
  const both = [childWork("a1retry", RETRY), childWork("a2socket", SOCKET)];
  let current = liveness(
    "in-turn",
    { backgroundWork: both },
    { quietSeconds: 40 },
  );
  const reads = await listSessionWithChildren(page, () => ({
    providerChildren,
    liveness: current,
  }));
  const session = await openSessionPage(page, baseURL, {
    owner: "self",
    processState: "in-turn",
    messages: twoTurns,
    session: { providerChildren },
    liveness: () => current,
  });
  await expect(rail(page)).toHaveText(/2 active$/);
  // Children are the only work, so the phase bar has nothing to add.
  await expect(phaseBar(page)).toHaveCount(0);
  await recordComposerLayout(page);
  const processReads = await settledProcessReads(page, reads);

  // Type while the first child ends and frames keep arriving.
  await typeEachKeyWithin100ms(
    session.composer,
    "Keep this draft as they end",
    (typed) => {
      current = liveness(
        "in-turn",
        typed.length < 6
          ? { backgroundWork: both }
          : {
              backgroundWork: typed.length < 8 ? both : both.slice(1),
              subagents: [
                { id: "a1retry", status: "completed" },
                { id: "a2socket", status: "running" },
              ],
            },
        // The frame that reports an end is output, so the turn is not quiet
        // while the ended child's work item is still there.
        { quietSeconds: typed.length === 6 || typed.length === 7 ? 0 : 40 },
      );
      report(session, current);
    },
  );
  await expect(rail(page)).toHaveText(/1 active · 1 finished$/);

  // The turn ends; the provider still holds the second child.
  current = liveness("idle", {
    backgroundWork: both.slice(1),
    subagents: [
      { id: "a1retry", status: "completed" },
      { id: "a2socket", status: "running" },
    ],
  });
  report(session, current);
  await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect(rail(page)).toHaveText(/1 active · 1 finished$/);

  current = liveness("idle", {
    subagents: [
      { id: "a1retry", status: "completed" },
      { id: "a2socket", status: "failed" },
    ],
  });
  report(session, current);
  await expect(rail(page)).toHaveText(/1 failed · 1 finished$/);

  expect(await railTexts(page)).toEqual([
    "Subagents2 active",
    "Subagents1 active · 1 finished",
    "Subagents1 failed · 1 finished",
  ]);
  expect(await composerLayouts(page)).toHaveLength(1);
  // The stream carried every change; none asked for the process list again.
  expect(reads.processes).toBe(processReads);
  await expect(session.composer).toHaveValue("Keep this draft as they end");

  await rail(page).click();
  const rows = page.getByRole("region", { name: "Subagents" });
  await expect(rows.getByRole("link", { name: /^Trace/ })).toContainText(
    "Failed",
  );
  await expect(rows.getByRole("link", { name: /^Check/ })).toContainText(
    "Completed",
  );

  // The session read still says both run. Losing and regaining the stream
  // must not show that in between.
  const subscribes = session.subscribes();
  const reread = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/processes",
  );
  await session.dropConnection();
  await expect.poll(session.subscribes).toBeGreaterThan(subscribes);
  // Reconnecting reads the session at once and the process list last.
  await (await reread).finished();
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  await expect(rail(page)).toHaveText(/1 failed · 1 finished$/);
  expect((await railTexts(page)).slice(2)).toEqual([
    "Subagents1 failed · 1 finished",
  ]);
});

test("a server whose stream has no liveness dates the turn by its process list", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(60_000);
  await recordRailTexts(page);
  const providerChildren = [
    nativeChild("a1retry", RETRY, { updatedAt: ago(20) }),
    // Recent, but from the turn before this one.
    nativeChild("a2socket", SOCKET, { updatedAt: ago(90) }),
  ];
  let listed = liveness("in-turn", {}, { turnStartedSecondsAgo: 60 });
  await listSessionWithChildren(page, () => ({
    providerChildren,
    liveness: listed,
  }));
  const session = await openSessionPage(page, baseURL, {
    owner: "self",
    processState: "in-turn",
    messages: twoTurns,
    session: { providerChildren },
  });
  await expect(rail(page)).toHaveText(/1 active · 1 finished$/);
  await expect(phaseBar(page)).toHaveCount(0);

  listed = liveness("idle");
  session.emit("status", { sessionId, state: "idle" });
  await expect(rail(page)).toHaveText(/2 finished$/);
  // The list may be read after the stream: until then the turn has no date.
  expect((await railTexts(page)).slice(-2)).toEqual([
    "Subagents1 active · 1 finished",
    "Subagents2 finished",
  ]);
});

test("an older server's children use recent activity, for their own turn only", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(60_000);
  const providerChildren = [
    nativeChild("a1retry", RETRY, { updatedAt: ago(20) }),
    nativeChild("a2socket", SOCKET, { updatedAt: ago(400) }),
  ];
  let current = liveness("in-turn", {}, { turnStartedSecondsAgo: 600 });
  await listSessionWithChildren(page, () => ({
    providerChildren,
    liveness: current,
  }));
  await recordRailTexts(page);
  const session = await openSessionPage(page, baseURL, {
    owner: "self",
    processState: "in-turn",
    messages: twoTurns,
    session: { providerChildren },
    liveness: () => current,
  });
  await expect(rail(page)).toHaveText(/1 active · 1 finished$/);

  // Neither a reload nor its reconnect passes through "finished".
  await page.reload();
  await expect(rail(page)).toHaveText(/1 active · 1 finished$/);
  await expect(session.composer).toBeVisible();
  expect(await railTexts(page)).toEqual(["Subagents1 active · 1 finished"]);

  current = liveness("idle");
  report(session, current);
  await expect(rail(page)).toHaveText(/2 finished$/);

  // The next turn starts inside the window but revives neither.
  current = liveness("in-turn", {}, { turnStartedSecondsAgo: 0 });
  report(session, current);
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  await expect(rail(page)).toHaveText(/2 finished$/);
  expect(await railTexts(page)).toEqual([
    "Subagents1 active · 1 finished",
    "Subagents2 finished",
  ]);
});

for (const viewport of [
  { name: "desktop", width: 1000, height: 600 },
  { name: "phone", width: 375, height: 812 },
]) {
  test(`every surface names the same mixed states on ${viewport.name}`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewport);
    const state = {
      providerChildren: [
        nativeChild("a1running", RETRY, { status: "running" }),
        nativeChild("a2failed", SOCKET, { status: "failed" }),
        nativeChild("a3done", "List the call sites", { status: "completed" }),
        nativeChild("a4stopped", "Compare the two parsers", {
          status: "interrupted",
        }),
      ],
      liveness: liveness(
        "in-turn",
        {
          backgroundWork: [
            childWork("a1running", RETRY),
            shellWork("b1shell", "pnpm test --watch"),
          ],
          subagents: [
            { id: "a1running", status: "running" },
            { id: "a2failed", status: "failed" },
            { id: "a3done", status: "completed" },
            { id: "a4stopped", status: "interrupted" },
          ],
        },
        { quietSeconds: 40 },
      ),
    };
    const expected = [
      [RETRY, "Running"],
      [SOCKET, "Failed"],
      ["List the call sites", "Completed"],
      ["Compare the two parsers", "Interrupted"],
    ] as const;
    await listSessionWithChildren(page, () => state);
    await openSessionPage(page, baseURL, {
      owner: "self",
      processState: "in-turn",
      messages: twoTurns,
      session: { providerChildren: state.providerChildren },
      liveness: () => state.liveness,
    });
    await expect(rail(page)).toHaveText(
      /1 active · 1 failed · 1 interrupted · 1 finished$/,
    );
    // The terminal is the phase bar's; the running child is the rail's.
    await expect(phaseBar(page)).toContainText("pnpm test --watch");
    await expect(phaseBar(page)).not.toContainText("tasks");
    await recordUiCapture(page, `rail-collapsed-${viewport.name}`, viewport);
    await rail(page).click();
    const rows = page.getByRole("region", { name: "Subagents" });
    await rows
      .getByRole("button", { name: "1 failed · 1 interrupted · 1 finished" })
      .click();
    for (const [title, status] of expected)
      await expect(
        rows.getByRole("link", { name: new RegExp(`^${title}`) }),
      ).toContainText(status);
    await page.mouse.move(0, 0);
    await recordUiCapture(page, `rail-expanded-${viewport.name}`, viewport);

    const listed = async () => {
      for (const [title, status] of expected)
        await expect(
          page
            .getByRole("main")
            .getByRole("listitem")
            .getByRole("link", { name: new RegExp(`^↳?\\s*${title}`) }),
        ).toContainText(status);
    };
    await page.goto(`${baseURL}/sessions`);
    await listed();
    await recordUiCapture(page, `cards-${viewport.name}`, viewport);

    await page
      .getByRole("button", { name: /sidebar/i })
      .first()
      .click();
    const disclosure = page
      .getByRole("button", { name: /^Show subagents for/ })
      .first();
    await expect(disclosure).toBeVisible();
    await expect(
      page.getByRole("img", { name: "1 active subagent (4 total)" }).first(),
    ).toBeVisible();
    await recordUiCapture(page, `sidebar-collapsed-${viewport.name}`, viewport);
    await disclosure.click();
    const outline = page.getByRole("list", { name: "4 provider subagents" });
    for (const [title, status] of expected)
      await expect(
        outline.getByRole("link", { name: new RegExp(`^${title}`) }).first(),
      ).toContainText(status);
    await page.mouse.move(0, 0);
    await recordUiCapture(page, `sidebar-expanded-${viewport.name}`, viewport);

    await page.goto(`${baseURL}/agents`);
    await listed();
    await recordUiCapture(page, `agents-${viewport.name}`, viewport);
  });
}
