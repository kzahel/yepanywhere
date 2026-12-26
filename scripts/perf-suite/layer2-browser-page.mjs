/**
 * How the nightly browser run finds its way around the built client: sessions
 * by their sidebar link, messages by the marker they carry.
 */
import { AFTER_MARKER } from "./layer2-native-stores.mjs";

/** The client leaves turns begun in the last minute alone. */
const TURN_AGE_MS = 120_000;

export const sessionLink = (page, session) =>
  page
    .locator(
      `[data-sidebar-sessions] a[href*="${encodeURIComponent(session.id)}"]`,
    )
    .first();

/** Rows of the visible transcript that carry this exact marker. */
export const markerRows = (page, marker) =>
  page
    .locator("[data-message-render-row]:visible")
    .filter({ hasText: new RegExp(`${marker}(?![\\w-])`) });

export const sessionLayers = (page) =>
  page.locator("[data-session-dom-linger]").count();

/** Whether the page asked for a session anew, or only for what it lacks. */
export function watchTranscriptRequests(page) {
  const requests = [];
  page.on("request", (request) => {
    const { pathname, searchParams } = new URL(request.url());
    const id = /\/sessions\/([\w-]{26,})$/.exec(pathname)?.[1];
    if (id && request.method() === "GET")
      requests.push({ id, resumed: searchParams.has("afterMessageId") });
  });
  /** What opening `session` just now asked for first. */
  return async (session, open) => {
    const before = requests.length;
    await open();
    const first = requests.slice(before).find(({ id }) => id === session.id);
    if (!first) return "not asked for";
    return first.resumed ? "cached" : "whole";
  };
}

/** Append as another process would, and remember it for every follower. */
export async function append(run, session, marker) {
  run.appended.set(session.key, [
    ...(run.appended.get(session.key) ?? []),
    marker,
  ]);
  await session.appendReply(marker, AFTER_MARKER);
}

export async function appendTurns(run, session, markers) {
  run.appended.set(session.key, [
    ...(run.appended.get(session.key) ?? []),
    ...markers,
  ]);
  await session.appendTurns(
    markers,
    run.profile.windowReplies,
    Date.now() - TURN_AGE_MS,
  );
}

export async function openSession(page, session, marker, timeout) {
  await sessionLink(page, session).click({ timeout });
  await markerRows(page, marker).first().waitFor({ timeout });
}
