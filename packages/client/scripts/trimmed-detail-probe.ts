/**
 * Runs in a blank page during the trimmed-detail acceptance run: the client's
 * own compile and Conversation View code, on responses the server really sent.
 */
import { projectConversationView } from "../src/lib/sessionDetail/conversationView";
import { buildSessionDetailRenderItems } from "../src/lib/sessionDetail/renderItems";
import type { Message } from "../src/types";
import { conversationViews } from "../test/utils/conversationBodyTrimParity";

interface Body {
  messages: Message[];
}
const messagesOf = (texts: readonly string[]) =>
  texts.flatMap((text) => (JSON.parse(text) as Body).messages);

/** The first place two values differ, for a report rather than a dump. */
function difference(left: unknown, right: unknown, path = ""): string | null {
  if (Object.is(left, right)) return null;
  if (
    !left ||
    !right ||
    typeof left !== "object" ||
    typeof right !== "object" ||
    Array.isArray(left) !== Array.isArray(right)
  )
    return `${path}: ${JSON.stringify(left)?.slice(0, 160)} is not ${JSON.stringify(right)?.slice(0, 160)}`;
  const [a, b] = [left, right] as Record<string, unknown>[];
  for (const key of new Set([...Object.keys(a!), ...Object.keys(b!)])) {
    const found = difference(a![key], b![key], `${path}/${key}`);
    if (found) return found;
  }
  return null;
}

const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

/** What only a trimmed response carries. None may survive hydration. */
const MARKERS = new Set(["_bodyTrimmed", "_trimmedOutput", "_thinkingCut"]);
const withoutMarkers = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value, (key, field: unknown) =>
      MARKERS.has(key) ? undefined : field,
    ),
  ) as unknown;

const probe = {
  /** Public, or the minifier drops it along with the memory being measured. */
  held: undefined as unknown,
  /** Time one load as the client does it: parse, compile, project. */
  time(text: string, provider: string) {
    const start = performance.now();
    const { messages } = JSON.parse(text) as Body;
    const parsed = performance.now();
    const items = buildSessionDetailRenderItems({ messages, provider });
    const compiled = performance.now();
    const rows = projectConversationView(items, {
      active: false,
      nowMs: Date.UTC(2026, 11, 1),
    });
    return {
      parseMs: parsed - start,
      compileMs: compiled - parsed,
      projectMs: performance.now() - compiled,
      rows: rows.length,
    };
  },
  /** Keep only what a loaded session keeps, for a heap reading. */
  hold(text: string | null, provider = "") {
    if (text === null) {
      this.held = undefined;
      return;
    }
    const { messages } = JSON.parse(text) as Body;
    this.held = provider
      ? [messages, buildSessionDetailRenderItems({ messages, provider })]
      : messages;
  },
  /** Null when both loads show the same Conversation View, markers aside. */
  compareViews(full: string[], trimmed: string[], provider: string) {
    const [a, b] = [full, trimmed].map((pages) => {
      const { views, labels } = conversationViews(messagesOf(pages), provider);
      return withoutMarkers({ views, labels });
    });
    return difference(a, b);
  },
  /** Null when hydrated copies make the trimmed load equal the full one. */
  compareHydrated(
    full: string[],
    trimmed: string[],
    hydrated: string[],
    provider: string,
  ) {
    const id = (message: Message) => String(message.uuid ?? message.id);
    const bodies = new Map(
      messagesOf(hydrated).map((message) => [id(message), message]),
    );
    const complete = messagesOf(full);
    const filled = messagesOf(trimmed).map((message) =>
      "_bodyTrimmed" in message
        ? (bodies.get(id(message)) ?? message)
        : message,
    );
    const transcript = (messages: Message[]) =>
      plain(buildSessionDetailRenderItems({ messages, provider }));
    return {
      messages: difference(complete, filled),
      transcript: difference(transcript(complete), transcript(filled)),
    };
  },
};
export type TrimmedDetailProbe = typeof probe;

declare global {
  interface Window {
    trimmedDetailProbe: TrimmedDetailProbe;
  }
}
window.trimmedDetailProbe = probe;
