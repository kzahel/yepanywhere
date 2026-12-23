import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import type { Page, TestInfo } from "@playwright/test";
import { InstallService } from "../../server/src/services/InstallService.js";
import { SERVER_CAPABILITIES, toUrlProjectId } from "../../shared/src/index.js";
import { expect, test } from "./fixtures.js";
import { routeWithDrain } from "./support/managed-routes.js";
import {
  startTypingDiagnostics,
  typingAckLimitMs,
} from "./support/typing-diagnostics.js";
import { presentUiCaptures, recordUiCapture } from "./support/ui-capture.js";
import {
  type YaServerProcess,
  disposeYaServerProcess,
  startYaServerProcess,
} from "./support/ya-server-process.js";

// Trimmed loading (topics/conversation-view.md) against the real session
// routes and the real trimmer. Only hydration replies are held or failed, so
// that each case decides when bodies arrive.
test.use({ draftSessionIds: [], serviceWorkers: "block" });
test.setTimeout(60_000);

const SESSION_ID = "7e1d0000-0000-4000-8000-000000000199";
// The first window is the last 20 turns: about 1,660 messages, half of them
// trimmed, so filling it takes two hydration requests.
const TURNS = 40;
const CALLS = 40;
const summarySelector = "[data-conversation-activity-summary]";
const status = "[data-conversation-activity-row] [data-absent-bodies-status]";

let server: YaServerProcess;
let sessionFile = "";
let sessionUrl = "";
let rowCount = 0;
/** Requests a failed case left waiting, which would hold up its teardown. */
let releaseHeld = () => {};
test.afterEach(() => releaseHeld());

/** Rows a minute apart, so only the last few are at the live edge and whole. */
const at = (step: number) =>
  new Date(Date.UTC(2026, 10, 1, 0, step)).toISOString();

const body = (label: string) =>
  Array.from({ length: 60 }, (_, line) => `${label} output line ${line}`).join(
    "\n",
  );

const prose = (label: string) =>
  Array.from(
    { length: 4 },
    (_, index) =>
      `${label} paragraph ${index}. The change keeps every row in place and says so in a sentence long enough to wrap on a phone.`,
  ).join("\n\n");

/** Rows as Claude stores them, continuing the chain of the ones before. */
function sessionRows(projectPath: string) {
  let parentUuid: string | null = null;
  const row = (uuid: string, type: "user" | "assistant", fields: object) => {
    const line = JSON.stringify({
      type,
      uuid,
      parentUuid,
      cwd: projectPath,
      sessionId: SESSION_ID,
      timestamp: at(rowCount++),
      ...fields,
    });
    parentUuid = uuid;
    return `${line}\n`;
  };
  const say = (uuid: string, content: object[]) =>
    row(uuid, "assistant", { message: { role: "assistant", content } });
  const call = (id: string, name: string, input: object, result: object) =>
    say(`${id}-use`, [{ type: "tool_use", id, name, input }]) +
    row(`${id}-result`, "user", {
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content: body(id) }],
      },
      toolUseResult: result,
    });
  const bash = (id: string) =>
    call(
      id,
      "Bash",
      { command: `pnpm test ${id}`, description: `Run ${id}` },
      { stdout: body(id), stderr: "", interrupted: false },
    );
  const read = (id: string) => {
    const filePath = join(projectPath, `src/${id}.ts`);
    return call(
      id,
      "Read",
      { file_path: filePath },
      {
        type: "text",
        file: {
          filePath,
          content: body(id),
          numLines: 60,
          startLine: 1,
          totalLines: 60,
        },
      },
    );
  };
  return {
    turn(n: number, calls: number): string {
      let text = row(`prompt-${n}`, "user", {
        message: { role: "user", content: `Prompt ${n}: check the build` },
      });
      text += say(`think-${n}`, [
        {
          type: "thinking",
          thinking: `Thought ${n}. ${"I weigh the options again. ".repeat(20)}`,
          signature: "s".repeat(300),
        },
      ]);
      for (let index = 0; index < calls; index += 1) {
        const id = `t${n}c${index}`;
        text += index % 4 === 2 || index % 4 === 3 ? read(id) : bash(id);
      }
      return (
        text + say(`reply-${n}`, [{ type: "text", text: prose(`Reply ${n}`) }])
      );
    },
    note: (n: number) =>
      say(`note-${n}`, [{ type: "text", text: `Concurrent note ${n}.` }]),
  };
}
let rows: ReturnType<typeof sessionRows>;

test.beforeAll(async () => {
  server = await startYaServerProcess({
    label: "trimmed conversation",
    serveBuiltClient: true,
    setupProfile: async ({ claudeSessionsDir, dataDir, profileDir }) => {
      const projectPath = join(profileDir, "project");
      mkdirSync(projectPath, { recursive: true });
      rows = sessionRows(projectPath);
      sessionFile = join(
        claudeSessionsDir,
        hostname(),
        projectPath.replace(/\//g, "-"),
        `${SESSION_ID}.jsonl`,
      );
      mkdirSync(dirname(sessionFile), { recursive: true });
      let text = "";
      for (let n = 0; n < TURNS; n += 1) text += rows.turn(n, CALLS);
      writeFileSync(sessionFile, text);
      const install = new InstallService({ dataDir });
      await install.initialize();
      await install.recordSuccessfulProviders(["claude"]);
      sessionUrl = `/projects/${toUrlProjectId(projectPath)}/sessions/${SESSION_ID}`;
    },
  });
});
test.afterAll(async () => {
  if (server) await disposeYaServerProcess(server);
  await presentUiCaptures();
});

/** Open the session, holding every hydration until the case answers it. */
async function openSession(
  page: Page,
  { trimmed = true, supported = true } = {},
) {
  const views: (string | null)[] = [];
  const errors: string[] = [];
  const held: ((fail: boolean) => void)[] = [];
  const traffic = { hydrations: 0, finished: 0 };
  let holding = true;
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname.startsWith("/api/") &&
      url.pathname.endsWith(`/sessions/${SESSION_ID}`) &&
      !url.searchParams.has("afterMessageId")
    )
      views.push(url.searchParams.get("view"));
  });
  await page.addInitScript((enabled) => {
    localStorage.setItem(
      "yep-anywhere-developer-mode",
      JSON.stringify({ trimmedConversationLoadingEnabled: enabled }),
    );
  }, trimmed);
  if (!supported) {
    await routeWithDrain(page, "**/api/version*", async (route) => {
      const response = await route.fetch();
      const version = (await response.json()) as {
        capabilityBits: [word: number, bits: number][];
      };
      // As a server from before the capability: its bit is not advertised.
      const { id } = SERVER_CAPABILITIES.condensedSessionDetail;
      version.capabilityBits = version.capabilityBits.map(([word, bits]) => [
        word,
        word === Math.floor(id / 32) ? (bits & ~(1 << (id % 32))) >>> 0 : bits,
      ]);
      await route.fulfill({ response, json: version });
    });
  }
  await routeWithDrain(page, "**/messages/hydrate", async (route) => {
    traffic.hydrations += 1;
    const fail =
      holding && (await new Promise<boolean>((resolve) => held.push(resolve)));
    if (fail) await route.fulfill({ status: 500, json: { error: "offline" } });
    else await route.fulfill({ response: await route.fetch() });
    traffic.finished += 1;
  });
  const release = () => {
    holding = false;
    for (const resolve of held.splice(0)) resolve(false);
  };
  releaseHeld = release;
  await page.goto(`${server.baseUrl}${sessionUrl}`);
  await expect(
    page.getByText(`Reply ${TURNS - 1} paragraph 3.`),
  ).toBeInViewport({ timeout: 20_000 });
  return {
    errors,
    traffic,
    views,
    /** Answer the oldest held request. */
    async answer({ fail = false } = {}) {
      await expect.poll(() => held.length).toBeGreaterThan(0);
      held.shift()!(fail);
    },
    release,
  };
}

const absentRows = (page: Page) => page.locator("[data-absent-body]");
const toggleConversationView = (page: Page) =>
  page
    .locator(
      "[data-message-input-toolbar] [data-conversation-view-toolbar-button]",
    )
    .first()
    .click();

/** Distance of an element's top from the top of the transcript viewport. */
function offsetInTranscript(page: Page, selector: string) {
  return page.evaluate((target) => {
    const list = document.querySelector("[data-message-list]")!;
    const element = document.querySelector(target);
    if (!element) return null;
    return (
      element.getBoundingClientRect().top -
      list.parentElement!.getBoundingClientRect().top
    );
  }, selector);
}

const bottomGap = (page: Page) =>
  page.locator("[data-message-list]").evaluate((list) => {
    const viewport = list.parentElement!;
    return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
  });

/** Scroll as a reader does, so following stops and held anchors are dropped. */
async function wheel(page: Page, deltaY: number) {
  await page.locator("[data-message-list]").hover();
  await page.mouse.wheel(0, deltaY);
  await page.waitForTimeout(150);
}

/** The first prose in view: what can be read while tool rows still load. */
const visibleProse = (page: Page) =>
  page.evaluate(() => {
    const list = document.querySelector("[data-message-list]")!;
    const viewport = list.parentElement!.getBoundingClientRect();
    for (const row of list.querySelectorAll<HTMLElement>(
      '[data-render-type="text"], [data-render-type="user_prompt"]',
    )) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > viewport.top && rect.top < viewport.bottom)
        return `[data-render-id="${row.dataset.renderId}"]`;
    }
    return null;
  });

async function typeDuringHydration(
  page: Page,
  testInfo: TestInfo,
  text: string,
  onKey: (index: number) => Promise<void> | void,
) {
  const composer = page.locator("textarea[data-composer-input]").first();
  await composer.focus();
  const record = await startTypingDiagnostics(composer);
  const samples = await composer.evaluateHandle((element) => {
    const input = element as HTMLTextAreaElement;
    const taken: { value: string; ms: number; focused: boolean }[] = [];
    input.addEventListener("keydown", (event) =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() =>
          taken.push({
            value: input.value,
            ms: performance.now() - event.timeStamp,
            focused: input === document.activeElement,
          }),
        ),
      ),
    );
    return taken;
  });
  for (const [index, character] of [...text].entries()) {
    await onKey(index);
    await page.keyboard.type(character, { delay: 20 });
    await page.waitForTimeout(40);
  }
  await expect(composer).toHaveValue(text);
  await expect
    .poll(() => samples.evaluate((taken) => taken.length))
    .toBe(text.length);
  const taken = await samples.jsonValue();
  const max = Math.max(...taken.map((sample) => sample.ms));
  await record(testInfo, "trimmed-hydration", taken, max);
  console.log(
    `Typing during hydration: ${taken.length} keys, maximum ${max.toFixed(1)} ms`,
  );
  expect(taken.map((sample) => sample.value)).toEqual(
    [...text].map((_, index) => text.slice(0, index + 1)),
  );
  expect(taken.every((sample) => sample.focused)).toBe(true);
  expect(max).toBeLessThanOrEqual(typingAckLimitMs);
}

for (const viewport of [
  { name: "desktop", width: 1000, height: 600 },
  { name: "phone", width: 375, height: 812 },
] as const) {
  test(`an expanded turn loads, fails and retries in place on ${viewport.name}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const session = await openSession(page);
    expect(session.views[0]).toBe("conversation");
    expect(session.traffic.hydrations).toBe(0);

    const summary = page.locator(summarySelector).last();
    const row = await summary.evaluate(
      (element) =>
        `[data-render-id="${element.closest<HTMLElement>("[data-render-id]")!.dataset.renderId}"] `,
    );
    await wheel(page, -40);
    // Focusing may scroll the summary clear of the composer, so do it first.
    await summary.focus();
    const before = await offsetInTranscript(page, row + summarySelector);
    const inPlace = async () => {
      const now = await offsetInTranscript(page, row + summarySelector);
      expect(Math.abs(now! - before!)).toBeLessThanOrEqual(1.5);
    };
    await page.keyboard.press("Enter");
    await expect(page.locator(status)).toContainText("Loading");
    await expect(absentRows(page).first()).toBeAttached();
    await expect(page.locator(summarySelector).last()).toBeFocused();
    await inPlace();
    await recordUiCapture(page, `trimmed-loading-${viewport.name}`, viewport);

    await session.answer({ fail: true });
    const retry = page.locator(status).getByRole("button", { name: "Retry" });
    await expect(retry).toBeVisible();
    await inPlace();
    await recordUiCapture(page, `trimmed-failed-${viewport.name}`, viewport);
    await retry.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(status)).toContainText("Loading");
    await expect(page.locator(row + summarySelector)).toBeFocused();

    await session.answer();
    await expect(page.locator(status)).toHaveCount(0);
    await expect(absentRows(page)).toHaveCount(0);
    await inPlace();
    await expect(page.locator(row + summarySelector)).toBeFocused();
    await recordUiCapture(page, `trimmed-loaded-${viewport.name}`, viewport);

    // Everything is here now, so opening it again asks for nothing.
    const requests = session.traffic.hydrations;
    await page.keyboard.press("Enter");
    await expect(page.locator(row + summarySelector)).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await page.keyboard.press("Enter");
    await expect(page.locator(row + summarySelector)).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await expect(absentRows(page)).toHaveCount(0);
    expect(session.traffic.hydrations).toBe(requests);
    expect(session.errors).toEqual([]);
  });
}

test("turning Conversation View off fills a large window without moving the reader or the composer", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1000, height: 600 });
  const session = await openSession(page);
  // Following the tail, late bodies above it keep it at the tail.
  expect(await bottomGap(page)).toBeLessThanOrEqual(4);
  await toggleConversationView(page);
  await expect(absentRows(page).first()).toBeAttached();
  await expect(page.locator("[data-absent-bodies-announcement]")).toHaveText(
    "Loading details",
  );
  await wheel(page, -900);
  await recordUiCapture(page, "trimmed-view-off-desktop");
  const prose = (await visibleProse(page))!;
  const before = await offsetInTranscript(page, prose);
  const offsets: number[] = [];

  await typeDuringHydration(
    page,
    testInfo,
    "Typing goes on while every body in the window arrives",
    async (index) => {
      if (index === 5) session.release();
      if (index % 8 === 7) appendFileSync(sessionFile, rows.note(index));
      if (index % 5 === 0)
        offsets.push((await offsetInTranscript(page, prose))!);
    },
  );
  await expect(absentRows(page)).toHaveCount(0, { timeout: 20_000 });
  offsets.push((await offsetInTranscript(page, prose))!);
  const moved = Math.max(...offsets.map((now) => Math.abs(now - before!)));
  console.log(
    `Reading position moved at most ${moved.toFixed(1)} px over ${session.traffic.hydrations} hydration requests`,
  );
  expect(moved).toBeLessThanOrEqual(2);
  expect(session.traffic.hydrations).toBe(2);
  await expect(page.locator("[data-absent-bodies-announcement]")).toHaveText(
    "Details loaded",
  );

  // Back to the condensed view: nothing is missing, so nothing is requested.
  const requests = session.traffic.hydrations;
  await toggleConversationView(page);
  await page.locator(summarySelector).last().click();
  await expect(absentRows(page)).toHaveCount(0);
  expect(session.traffic.hydrations).toBe(requests);
  expect(session.errors).toEqual([]);
});

test("late bodies keep a following reader at the tail", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const session = await openSession(page);
  await toggleConversationView(page);
  await expect(absentRows(page).first()).toBeAttached();
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(4);
  session.release();
  await expect(absentRows(page)).toHaveCount(0, { timeout: 20_000 });
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(4);
  expect(session.errors).toEqual([]);
});

test("without the setting or the server's support, sessions load complete", async ({
  browser,
}) => {
  for (const options of [
    { trimmed: false },
    { trimmed: true, supported: false },
  ]) {
    const context = await browser.newContext({
      viewport: { width: 1000, height: 600 },
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    const session = await openSession(page, options);
    await page.locator(summarySelector).last().click();
    await expect(page.locator("[data-tool-row]").first()).toBeAttached();
    expect(new Set(session.views)).toEqual(new Set([null]));
    expect(session.traffic.hydrations).toBe(0);
    await expect(
      page.locator(
        "[data-absent-body], [data-absent-bodies-status], [data-absent-bodies-announcement]",
      ),
    ).toHaveCount(0);
    if (options.supported === false) {
      await page.goto(`${server.baseUrl}/settings/development`);
      const setting = page.getByRole("switch", {
        name: "Trimmed conversation loading",
      });
      await expect(setting).toBeChecked();
      await expect(
        page.getByText("This server does not support it", { exact: false }),
      ).toBeVisible();
      await setting.scrollIntoViewIfNeeded();
      await recordUiCapture(page, "trimmed-setting-unsupported-desktop");
      await page.setViewportSize({ width: 375, height: 812 });
      await setting.scrollIntoViewIfNeeded();
      await recordUiCapture(page, "trimmed-setting-unsupported-phone");
    }
    expect(session.errors).toEqual([]);
    await context.close();
  }
});
