/**
 * Whether the built client mounts and keeps only part of a long transcript,
 * seen in the page itself: a production build exposes no counters.
 */
import { performance } from "node:perf_hooks";
import {
  appendTurns,
  markerRows,
  openSession,
} from "./layer2-browser-page.mjs";
import { wait } from "./process-fixture.mjs";

/** Opened last in a cycle, so the page's cache has room for only the latest. */
export const WINDOW_SESSIONS = ["window-claude", "window-codex"];
/** The client opens and keeps this many turns, and trims once past the limit. */
export const KEPT_TURNS = 20;
const TRIM_ABOVE_TURNS = 30;
/** Enough new turns to need a render window, then enough to need a trim. */
const WINDOWED_TURNS = 5;
const TRIMMING_TURNS = TRIM_ABOVE_TURNS + 1 - KEPT_TURNS - WINDOWED_TURNS;

/** What of the visible transcript is mounted, and whether that is all of it. */
const readTranscriptWindow = (page) =>
  page.evaluate(() => {
    const visible = (selector) =>
      [...document.querySelectorAll(selector)].filter((element) =>
        element.checkVisibility(),
      );
    const markers = visible("[data-message-render-row]").flatMap(
      (row) => row.textContent.match(/window-\w+-\w+/g) ?? [],
    );
    const boundary = "[data-transcript-render-boundary]";
    const starts = document.querySelectorAll(
      '[data-transcript-render-boundary="row-start"]',
    ).length;
    return {
      windowed: document.querySelector(boundary) !== null,
      entries: starts,
      messageRows: visible("[data-message-render-row]").length,
      turns: markers.length,
      oldestTurn: markers[0] ?? null,
      newestTurn: markers.at(-1) ?? null,
    };
  });

/** Read the transcript window once it says what `settled` waits for. */
async function transcriptWindow(page, settled, timeout) {
  const deadline = performance.now() + timeout;
  while (true) {
    const window = await readTranscriptWindow(page);
    if (settled(window) || performance.now() > deadline) return window;
    await wait(50);
  }
}

/**
 * Grow an open transcript past what the page may mount, then past what it may
 * keep, and record what it did each time.
 */
export async function outgrowWindow(run, page, session, label) {
  const timeout = run.profile.ceilings.requestMs;
  await openSession(page, session, session.marker, timeout);
  const opened = await transcriptWindow(
    page,
    ({ turns }) => turns === KEPT_TURNS,
    2_000,
  );
  const grow = async (name, turns) => {
    const markers = Array.from(
      { length: turns },
      (_, index) => `${session.key}-${label}${name}${index}`,
    );
    await appendTurns(run, session, markers);
    await markerRows(page, markers.at(-1)).first().waitFor({ timeout });
  };
  await grow("w", WINDOWED_TURNS);
  const windowed = await transcriptWindow(page, (w) => w.windowed, 5_000);
  await grow("t", TRIMMING_TURNS);
  const trimmed = await transcriptWindow(page, (w) => !w.windowed, 5_000);
  return {
    loadedTurns: KEPT_TURNS + WINDOWED_TURNS,
    opened,
    windowed,
    trimmed,
  };
}
