import { join } from "node:path";
import type { Browser, Locator, Page } from "@playwright/test";
import type {
  CorpusSession,
  CorpusStep,
} from "../../server/test/utils/trimmed-session-corpus.js";
import {
  drainManagedRoutes,
  routeWithDrain,
} from "../e2e/support/managed-routes.js";
import {
  ABSENT_BODIES,
  setTrimmedLoading,
  toggleConversationView,
  typeAndSample,
  withoutTrimmedLoadingSupport,
} from "../e2e/support/trimmed-loading.js";

export const VIEWPORTS = {
  desktop: { width: 1000, height: 600 },
  phone: { width: 375, height: 812 },
} as const;
export type ViewportName = keyof typeof VIEWPORTS;

export interface Shot {
  name: string;
  width: number;
  height: number;
  path: string;
}
export interface BrowserRun {
  browser: Browser;
  baseUrl: string;
  sessionUrl(session: CorpusSession): string;
  screenshots: string;
  shots: Shot[];
}

/** `unsupported`: the setting is on, but the server lacks the capability. */
export type ClientMode = "off" | "on" | "unsupported";

export interface Visit {
  session: CorpusSession;
  viewport: ViewportName;
  mode: ClientMode;
  /** Visible transcript text after each step, and how long it took to settle. */
  text: Record<string, string>;
  ms: Record<string, number>;
  /** Session-detail requests with, and all of them without, a `view`. */
  viewRequests: number;
  detailRequests: number;
  hydrations: number;
  /** Relationship requests refused for a session that was never listed. */
  unlisted: number;
  /** Page errors, console errors and warnings, and foreign requests. */
  complaints: string[];
}

/**
 * Rows a step may put on the page at once. Every tool row forces a layout of
 * the whole page as it mounts (gaps/tool-row-metrics-force-layout-per-row.md),
 * so 1,200 rows of messages freeze it for half a minute in either mode.
 */
const MAX_ROW_MESSAGES = 600;

const SUMMARY = "[data-conversation-activity-summary]";
const SETTLE_MS = 30_000;

/**
 * Text of the rows on the page. `innerText` skips what is hidden, such as the
 * status region that only announces loading. Quote buttons are left out: they
 * exist only beside paragraphs near the scroll position.
 */
async function transcriptText(page: Page): Promise<string> {
  // Two equal readings: rows arrive over several frames in a long transcript.
  let previous = "";
  for (const end = Date.now() + SETTLE_MS; Date.now() < end; ) {
    await page.waitForFunction(
      () =>
        !document.querySelector(
          '[data-message-list-progressive-hydrating="true"], [data-absent-body]',
        ),
      undefined,
      { timeout: SETTLE_MS },
    );
    const text = await page
      .locator("[data-message-list]")
      .evaluate((list: HTMLElement) => {
        const style = document.createElement("style");
        style.textContent =
          "[data-text-block-quote-rail] * { visibility: hidden !important }";
        document.head.append(style);
        const text = list.innerText.replace(/\s+/g, " ").trim();
        style.remove();
        return text;
      });
    if (text && text === previous) return text;
    previous = text;
    await page.waitForTimeout(100);
  }
  throw new Error("The transcript did not settle");
}

async function open(
  run: BrowserRun,
  session: CorpusSession,
  viewport: ViewportName,
  mode: ClientMode,
) {
  const context = await run.browser.newContext({
    viewport: VIEWPORTS[viewport],
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(SETTLE_MS);
  const visit: Visit = {
    session,
    viewport,
    mode,
    text: {},
    ms: {},
    viewRequests: 0,
    detailRequests: 0,
    hydrations: 0,
    unlisted: 0,
    complaints: [],
  };
  page.on("pageerror", (error) => visit.complaints.push(error.message));
  page.on("console", (message) => {
    const { url } = message.location();
    // The server knows relationships by Yep Anywhere ID only. A session opened
    // by its native ID before anything listed it does not have one yet.
    if (message.text().includes("404") && url.includes("/relationships?"))
      visit.unlisted += 1;
    else if (["error", "warning"].includes(message.type()))
      visit.complaints.push(`${message.type()}: ${message.text()} (${url})`);
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!/^(http|ws)s?:$/.test(url.protocol)) return;
    if (url.host !== new URL(run.baseUrl).host)
      visit.complaints.push(`foreign request: ${request.url()}`);
    if (url.searchParams.has("view")) visit.viewRequests += 1;
    if (url.pathname.endsWith("/messages/hydrate")) visit.hydrations += 1;
    if (
      url.pathname.startsWith("/api/projects/") &&
      url.pathname.endsWith(`/sessions/${session.id}`)
    )
      visit.detailRequests += 1;
  });
  // The app's own registration would log that Playwright blocks it.
  await context.addInitScript(() => {
    Reflect.deleteProperty(Navigator.prototype, "serviceWorker");
  });
  await setTrimmedLoading(page, mode !== "off");
  if (mode === "unsupported") await withoutTrimmedLoadingSupport(page);
  const start = performance.now();
  await page.goto(run.sessionUrl(session));
  await page
    .locator("[data-message-list]")
    .getByText(session.lastReply, { exact: false })
    .first()
    .waitFor();
  visit.ms["last reply shown"] = performance.now() - start;
  return {
    page,
    visit,
    async close() {
      await drainManagedRoutes(page);
      await context.close();
    },
  };
}

async function shoot(run: BrowserRun, page: Page, name: string, on: Visit) {
  const file = `${name}-${on.viewport}`.replaceAll(" ", "-");
  const path = join(run.screenshots, `${file}.png`);
  await page.screenshot({ animations: "disabled", path });
  run.shots.push({
    name: file,
    ...VIEWPORTS[on.viewport],
    path,
  });
}

/** Load the page before this one, as a reader does, and wait for its rows. */
async function loadOlder(page: Page, sessionId: string) {
  const button = page
    .locator("[data-load-older-messages]")
    .getByRole("button")
    .first();
  await button.evaluate((element: HTMLElement) =>
    element.focus({ preventScroll: true }),
  );
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().includes(`/sessions/${sessionId}?`) &&
        response.url().includes("beforeMessageId="),
    ),
    page.keyboard.press("Enter"),
  ]);
  if (!response.ok()) throw new Error(`Load older: HTTP ${response.status()}`);
}

/** The transcript as a new page loads it, with the setting off. */
export async function readFresh(run: BrowserRun, session: CorpusSession) {
  const { page, close } = await open(run, session, "desktop", "off");
  try {
    return await transcriptText(page);
  } finally {
    await close();
  }
}

/** Everything a reader does to one session, recording what they see. */
export async function visitSession(
  run: BrowserRun,
  session: CorpusSession,
  sizes: { newestTurn: number; window: number },
  viewport: ViewportName,
  mode: ClientMode,
  capture: boolean,
): Promise<Visit> {
  const { page, visit, close } = await open(run, session, viewport, mode);
  const see = async (step: string, act?: () => Promise<unknown>) => {
    const start = performance.now();
    await act?.();
    visit.text[step] = await transcriptText(page);
    visit.ms[step] = performance.now() - start;
    if (capture)
      await shoot(run, page, `${session.kind}-${mode}-${step}`, visit);
  };
  try {
    await see("opened");
    if (sizes.newestTurn <= MAX_ROW_MESSAGES) {
      await see("turn expanded", () => page.locator(SUMMARY).last().click());
      await see("turn collapsed", () =>
        page.locator(`${SUMMARY}[aria-expanded="true"]`).last().click(),
      );
    }
    if (sizes.window <= MAX_ROW_MESSAGES) {
      await see("full transcript", () => toggleConversationView(page));
      await see("conversation again", () => toggleConversationView(page));
    }
    if (session.kind === "deep") {
      const before = visit.text.opened!.length;
      await see("older page", async () => {
        await loadOlder(page, session.id);
        await page.waitForFunction(
          (length) =>
            document
              .querySelector<HTMLElement>("[data-message-list]")!
              .innerText.replace(/\s+/g, " ").length > length,
          before,
        );
      });
      await see("oldest turn expanded", () =>
        page.locator(SUMMARY).first().click(),
      );
    }
  } catch (error) {
    await shoot(run, page, `failed-${session.provider}-${mode}`, visit).catch(
      () => {},
    );
    visit.complaints.push(`did not finish: ${(error as Error).message}`);
  } finally {
    await close();
  }
  return visit;
}

export interface TypingRun {
  provider: string;
  mode: ClientMode;
  keys: number;
  maxMs: number;
  medianMs: number;
  over100Ms: number;
  complaints: string[];
}

const TEXT = "Typing goes on while bodies arrive";

/**
 * Type one key at a time while every body in the window is being fetched and
 * the provider appends rows. The first hydration reply is held until a few
 * keys in, so that it cannot finish before the typing starts.
 */
export async function typeWhileLive(
  run: BrowserRun,
  session: CorpusSession,
  mode: ClientMode,
): Promise<{ typing: TypingRun; visit: Visit }> {
  const { page, visit, close } = await open(run, session, "desktop", mode);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await routeWithDrain(page, "**/messages/hydrate", async (route) => {
    await held;
    await route.fulfill({ response: await route.fetch() });
  });
  const live = (n: number): CorpusStep[] => [
    { type: "thinking", text: `Live thought ${mode} ${n}.` },
    {
      type: "call",
      tool: "shell",
      path: "src/area0/module-0.ts",
      body: `live output ${n}\n`.repeat(200),
    },
    { type: "reply", text: `Live note ${mode} ${n}.` },
  ];
  try {
    await toggleConversationView(page);
    if (mode === "on")
      await page.locator(ABSENT_BODIES).first().waitFor({ state: "attached" });
    const composer: Locator = page
      .locator("textarea[data-composer-input]")
      .first();
    await composer.focus();
    let notes = 0;
    const samples = await typeAndSample(page, composer, TEXT, async (index) => {
      if (index === 5) release();
      if (index % 8 === 6) await session.append(live(notes++));
    });
    for (const [index, sample] of samples.entries())
      if (sample.value !== TEXT.slice(0, index + 1) || !sample.focused)
        visit.complaints.push(`key ${index} was lost or moved focus`);
    if ((await composer.inputValue()) !== TEXT)
      visit.complaints.push("the composer lost text");
    await page
      .locator("[data-message-list]")
      .getByText(`Live note ${mode} ${notes - 1}.`)
      .first()
      .waitFor();
    await composer.fill("");
    await toggleConversationView(page);
    visit.text.live = await transcriptText(page);
    await shoot(run, page, `live-${session.provider}-${mode}`, visit);
    const times = samples.map(({ ms }) => ms).sort((a, b) => a - b);
    return {
      visit,
      typing: {
        provider: session.provider,
        mode,
        keys: samples.length,
        maxMs: times.at(-1)!,
        medianMs: times[times.length >> 1]!,
        over100Ms: times.filter((ms) => ms > 100).length,
        complaints: visit.complaints,
      },
    };
  } finally {
    release();
    await close();
  }
}

/** Where one transcript's text first departs from another's, or null. */
export function textDifference(expected: string, actual: string) {
  if (actual === expected) return null;
  let at = 0;
  while (at < expected.length && actual[at] === expected[at]) at += 1;
  const near = (text: string) =>
    JSON.stringify(text.slice(Math.max(0, at - 40), at + 80));
  return `${near(actual)} instead of ${near(expected)}`;
}

/** What a visit saw that the same visit with the setting off did not. */
export function compareVisits(off: Visit, other: Visit): string[] {
  const problems = [...other.complaints];
  for (const [step, expected] of Object.entries(off.text)) {
    const difference = textDifference(expected, other.text[step] ?? "");
    if (difference) problems.push(`${step}: ${difference}`);
  }
  const trims = other.mode === "on";
  if (trims !== other.viewRequests > 0)
    problems.push(`${other.viewRequests} requests carried view=`);
  if (other.hydrations > 0 !== (trims && "turn expanded" in other.text))
    problems.push(`${other.hydrations} hydration requests`);
  return problems;
}
