import { randomUUID } from "node:crypto";
import { expect, type Locator, test } from "@playwright/test";
import { resolveClaudeSdkNativeExecutable } from "../../server/src/sdk/providers/claude-executable.js";
import {
  startBossModel,
  startBossServer,
} from "./support/project-boss-fixture.js";
import { typeEachKeyWithin100ms } from "./support/session-page-harness.js";
import { recordUiCapture } from "./support/ui-capture.js";
import {
  disposeYaServerProcess,
  type YaServerProcess,
} from "./support/ya-server-process.js";

// Owns server and native CLI startup and five short provider turns.
test.setTimeout(120_000);
test.skip(
  !resolveClaudeSdkNativeExecutable(),
  "Requires the pinned native Claude CLI",
);

const desktop = { width: 1200, height: 700 };
const QUESTION = "Merge the carts?";
const PROSE = "The guest cart and the saved cart **both** hold items.";

test("the user answers a session's questions from its boss's page", async ({
  browser,
}) => {
  const model = await startBossModel();
  let server: YaServerProcess | undefined;
  const page = await browser.newPage({
    viewport: desktop,
    serviceWorkers: "block",
  });
  try {
    const fixture = await startBossServer(model);
    server = fixture.server;
    const { origin, projectId, projectPath, request } = fixture;
    await request("POST", "/projects", { path: projectPath });
    const listed = async (sessionId: string) => {
      const { sessions } = (await request("GET", "/sessions?limit=50")) as {
        sessions: {
          id: string;
          asyncQuestions?: {
            questions: { messageId: string; index: number }[];
          };
        }[];
      };
      return sessions.find(({ id }) => id === sessionId);
    };
    const create = async (message: string, title: string) => {
      const { sessionId } = await request(
        "POST",
        `/projects/${projectId}/session-creations`,
        {
          requestId: randomUUID(),
          message,
          provider: "claude",
          clientTimestamp: Date.now(),
        },
      );
      await expect
        .poll(async () => (await listed(sessionId)) !== undefined, {
          timeout: 30_000,
        })
        .toBe(true);
      await request("PUT", `/sessions/${sessionId}/metadata`, { title });
      return sessionId as string;
    };
    const worker = await create(
      `Fix the carts. QUESTION[${QUESTION}|Merge them|${PROSE}]`,
      "Checkout carts",
    );
    const boss = await create("Hello", "Boss");
    // A session can take a role once its transcript is on disk.
    await expect(() =>
      request("PUT", `/sessions/${boss}/project-boss`, { role: "boss" }),
    ).toPass({ timeout: 30_000 });
    await request("PUT", `/sessions/${worker}/project-boss`, {
      role: "member",
      projectId,
    });
    const asked = async () => (await listed(worker))?.asyncQuestions?.questions;
    await expect
      .poll(async () => (await asked())?.length, { timeout: 30_000 })
      .toBe(1);
    const { messageId, index } = (await asked())![0]!;
    const place = `ask=${messageId}:${index}`;
    const short = worker.slice(0, 8);

    await page.goto(`${origin}/projects/${projectId}/sessions/${boss}`);
    const composer = page.locator("textarea").first();
    const cards = page.locator("[data-async-question-reply]");
    const iconIn = (within: Locator) =>
      within.getByRole("link", { name: "Open the question in Checkout carts" });

    // A boss that only names the session in words still gets the icon.
    await composer.fill(
      `Ask me. QUESTION[For ${short}: merge both carts now?|Go ahead|\`${short}\` is done.]`,
    );
    await page.keyboard.press("Enter");
    const reworded = cards.first();
    await expect(reworded).toContainText("Answers this boss", {
      timeout: 30_000,
    });
    await iconIn(reworded).hover();
    await expect(page.locator("[data-question-context]")).toContainText(
      QUESTION,
    );
    await recordUiCapture(page, "named-in-words", desktop);
    await page.mouse.move(5, 5);
    await expect(page.locator("[data-question-context]")).toHaveCount(0);

    await composer.fill(`Pass it on. PASS[session=${worker} ${place}]`);
    await page.keyboard.press("Enter");

    // The card has the worker's words, which the boss left out.
    await expect(cards).toHaveCount(2, { timeout: 30_000 });
    const card = cards.last();
    await expect(card).toContainText(QUESTION, { timeout: 30_000 });
    await expect(card).toContainText(`Answers ${short} directly`);
    const icon = iconIn(card);
    await icon.hover();
    const context = page.locator("[data-question-context]");
    await expect(context.locator("strong")).toHaveText("both");
    // On its way in and over the text, the pointer keeps it open.
    const box = (await context.boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + box.height / 2, { steps: 12 });
    await page.waitForTimeout(300);
    await expect(context).toBeVisible();
    await recordUiCapture(page, "question-context", desktop);
    await page.mouse.move(5, 5);
    await expect(context).toHaveCount(0);

    // A middle click opens the worker on that question.
    const popup = page.context().waitForEvent("page");
    await icon.click({ button: "middle" });
    const opened = await popup;
    const there = opened.locator("[data-async-question-reply]");
    await expect(there).toBeInViewport({ timeout: 20_000 });
    await expect(there.getByRole("textbox")).toBeVisible();
    await opened.close();

    // The composer is lent to one reply, and the draft in it comes back.
    const offersToAttach = () =>
      page.locator("[data-file-drop-surface]").evaluate(async (surface) => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File(["x"], "x.txt"));
        const drag = (type: string) =>
          surface.dispatchEvent(
            new DragEvent(type, {
              dataTransfer,
              bubbles: true,
              cancelable: true,
            }),
          );
        const frame = () => new Promise((done) => requestAnimationFrame(done));
        drag("dragenter");
        await frame();
        await frame();
        const offered = [...document.querySelectorAll("[role=status]")].some(
          (status) => status.textContent?.includes("Drop files to attach"),
        );
        drag("dragleave");
        return offered;
      });
    expect(await offersToAttach()).toBe(true);
    await composer.fill("Later: check the stock");
    await card.getByRole("button", { name: "Reply in composer" }).click();
    const badge = page.getByTestId("worker-reply");
    await expect(badge).toContainText(
      `Replying directly to ${short} (Checkout carts)`,
    );
    await expect(composer).toHaveValue(`> ${QUESTION}\n\n`);
    await expect(composer).toBeFocused();

    // Files would go to the boss, whose attachments are not on offer now.
    expect(await offersToAttach()).toBe(false);
    // Editing a message to the boss takes the composer back for the boss.
    await composer.pressSequentially("Half");
    await page.getByRole("button", { name: "Edit latest message" }).click();
    await expect(badge).toHaveCount(0);
    await expect(composer).toHaveValue(/^Pass it on/);
    await page.getByRole("button", { name: "Cancel correction" }).click();
    await expect(composer).toHaveValue("Later: check the stock");
    await card.getByRole("button", { name: "Write a reply" }).click();
    await expect(card.getByRole("textbox")).toHaveValue("Half");
    await card.getByRole("button", { name: "Reply in composer" }).click();
    await expect(composer).toHaveValue(`> ${QUESTION}\n\n`);

    await typeEachKeyWithin100ms(composer, "Merge, but keep the coupons");
    await recordUiCapture(page, "reply-in-composer", desktop);
    await page.setViewportSize({ width: 375, height: 812 });
    await recordUiCapture(page, "reply-in-composer-phone", {
      width: 375,
      height: 812,
    });
    await page.setViewportSize(desktop);
    const before = model.requests.length;
    await composer.press("Enter");
    await expect(composer).toHaveValue("Later: check the stock");
    await expect(badge).toHaveCount(0);
    await expect(card).toContainText(
      `Sent to ${short}: Merge, but keep the coupons`,
    );
    await expect.poll(() => model.requests.length).toBeGreaterThan(before);
    const received = model.requests.slice(before).join("\n");
    expect(received).toContain(`> ${QUESTION}\\n\\nMerge, but keep`);
    await expect.poll(async () => (await asked())?.length).toBe(0);
    await card.scrollIntoViewIfNeeded();
    await recordUiCapture(page, "answered", desktop);
    // The session lists it no more, but what it asked can still be read.
    await page.reload();
    await iconIn(reworded).hover();
    await expect(page.locator("[data-question-context]")).toContainText(
      QUESTION,
      { timeout: 20_000 },
    );
    await page.mouse.move(5, 5);

    // Only the boss's next turn tells it, and none was started for it.
    const told = `User answered ${short} (${place}): \\"Merge, but keep the coupons\\"`;
    expect(model.requests.join("\n").includes(told)).toBe(false);
    await composer.press("Enter");
    await expect
      .poll(() => model.requests.join("\n").includes(told))
      .toBe(true);
  } catch (error) {
    await recordUiCapture(page, "failure").catch(() => {});
    throw error;
  } finally {
    await page.close();
    if (server) await disposeYaServerProcess(server);
    await model.close();
  }
});
