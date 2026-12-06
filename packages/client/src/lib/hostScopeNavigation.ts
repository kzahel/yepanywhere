/**
 * Moving a host-scoped page to another workspace host (docs/tactical/203,
 * Slice 3). A relay route names its host only in its first segment, so the
 * same page on another host keeps the rest of the path; query parameters
 * that name host-owned records (projects, executors, queue items) do not
 * travel, since another host's records never share their ids.
 */
import { RELAY_ROUTE_PREFIX } from "./remoteRoutePaths";

const RELAY_ROUTE_SUBPATH = new RegExp(
  `^${RELAY_ROUTE_PREFIX.replace(/[/-]/g, "\\$&")}/[^/]+(/.*)?$`,
);

/** The current relay route's page under another host's base path. */
export function hostScopedPath(pathname: string, nextBasePath: string): string {
  return `${nextBasePath}${pathname.match(RELAY_ROUTE_SUBPATH)?.[1] ?? ""}`;
}

/** `?…` holding only the named parameters, or "" when none remain. */
export function keepSearchParams(
  search: string | URLSearchParams,
  keep: readonly string[],
): string {
  const source = new URLSearchParams(search);
  const next = new URLSearchParams();
  for (const [name, value] of source) {
    if (keep.includes(name)) next.append(name, value);
  }
  const text = next.toString();
  return text ? `?${text}` : "";
}

function normalizeDraft(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function draftParagraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map(normalizeDraft)
    .filter(Boolean);
}

/** Every paragraph of `part` is, exactly, a paragraph of `whole`. */
function holdsParagraphs(whole: string, part: string): boolean {
  const paragraphs = new Set(draftParagraphs(whole));
  return draftParagraphs(part).every((paragraph) => paragraphs.has(paragraph));
}

/**
 * The New Session text the destination host should open with when unsent
 * text follows a host switch, or null to leave its own draft alone. The
 * destination's own unsent draft is kept, not overwritten. Text counts as
 * already present only as whole, equal paragraphs (ignoring whitespace),
 * never as a substring: "deploy" is not already in "Do not deploy".
 */
export function mergeCarriedNewSessionDraft(
  carried: string,
  existing: string,
): string | null {
  if (!normalizeDraft(carried)) return null;
  if (!normalizeDraft(existing)) return carried;
  if (holdsParagraphs(existing, carried)) return null;
  if (holdsParagraphs(carried, existing)) return carried;
  const separator = /\s$/.test(existing) ? "" : "\n\n";
  return `${existing}${separator}${carried}`;
}

/*
 * Page state for a host switch that detours through that host's sign-in.
 * The login form returns to the page by URL alone, so the state waits here,
 * in this tab only and never in the URL, for that host's page to open.
 */
const RETURN_STATE_PREFIX = "ya-host-scope-return:";
const RETURN_STATE_LIFETIME_MS = 30 * 60 * 1000;

function returnStateKey(hostId: string, pathname: string): string {
  return `${RETURN_STATE_PREFIX}${hostId}:${pathname}`;
}

export function stashHostScopeReturnState(
  hostId: string,
  pathname: string,
  state: object,
): void {
  try {
    sessionStorage.setItem(
      returnStateKey(hostId, pathname),
      JSON.stringify({ state, at: Date.now() }),
    );
  } catch {
    /* Without storage the switch still signs in; only its state is lost. */
  }
}

/** Whether state waits for this host's page, without taking it. */
export function peekHostScopeReturnState(
  hostId: string,
  pathname: string,
): string | null {
  try {
    return sessionStorage.getItem(returnStateKey(hostId, pathname));
  } catch {
    return null;
  }
}

/** Removes and returns the state waiting for this host's page, if fresh. */
export function takeHostScopeReturnState(
  hostId: string,
  pathname: string,
): object | null {
  const raw = peekHostScopeReturnState(hostId, pathname);
  if (raw === null) return null;
  try {
    sessionStorage.removeItem(returnStateKey(hostId, pathname));
    const parsed = JSON.parse(raw) as { state?: unknown; at?: unknown };
    const fresh =
      typeof parsed.at === "number" &&
      Date.now() - parsed.at < RETURN_STATE_LIFETIME_MS;
    return fresh && parsed.state && typeof parsed.state === "object"
      ? parsed.state
      : null;
  } catch {
    return null;
  }
}
