import {
  openBlockingAsks,
  yaAskKey,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import type { SessionUpdatedEvent } from "../watcher/EventBus.js";

/** A question found this long after it was asked is no news. */
const MAX_ASK_AGE_MS = 10 * 60 * 1000;
const MAX_TRACKED_SESSIONS = 500;

interface TextAskPushesDeps {
  /** Whether a question of this session may be pushed now. */
  allowed(sessionId: string): boolean;
  /** Resolves to whether any device got it. */
  send(
    event: SessionUpdatedEvent,
    title: string,
    key: string,
  ): Promise<boolean>;
  dismiss(sessionId: string): Promise<void>;
}

interface SessionAsks {
  /** Open questions already considered, so that each is pushed once. */
  keys: ReadonlySet<string>;
  /** Its notification may be on a device. */
  shown: boolean;
}

/**
 * Pushes the blocking `[YA-ASK]` questions that session updates report, and
 * takes the notification back once the user has answered. Asynchronous
 * questions never push.
 */
export class TextAskPushes {
  private readonly sessions = new Map<string, SessionAsks>();
  private readonly generations = new Map<string, number>();

  constructor(private readonly deps: TextAskPushesDeps) {}

  private bumpGeneration(sessionId: string): number {
    const next = (this.generations.get(sessionId) ?? 0) + 1;
    this.generations.set(sessionId, next);
    if (this.generations.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.generations.keys().next().value;
      if (oldest !== undefined) this.generations.delete(oldest);
    }
    return next;
  }

  private rememberSession(sessionId: string, asks: SessionAsks): void {
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, asks);
    if (this.sessions.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
  }

  async observe(event: SessionUpdatedEvent): Promise<void> {
    // Without the field the update says nothing about questions.
    if (!event.asyncQuestions) return;
    const { sessionId } = event;
    const open = openBlockingAsks(event.asyncQuestions);
    const known = this.sessions.get(sessionId);
    if (!open.length) {
      this.sessions.delete(sessionId);
      if (known?.shown && this.deps.allowed(sessionId))
        await this.deps.dismiss(sessionId);
      return;
    }
    const oldest = Date.now() - MAX_ASK_AGE_MS;
    const fresh = open.filter(
      (ask) =>
        !known?.keys.has(yaAskKey(ask)) &&
        !(ask.askedAt && Date.parse(ask.askedAt) < oldest),
    );
    const allowed = this.deps.allowed(sessionId);
    if (!allowed && !known) return;
    // Recorded before the first wait: another update can come during it.
    const asks: SessionAsks = {
      keys: new Set(open.map(yaAskKey)),
      shown: known?.shown ?? false,
    };
    this.rememberSession(sessionId, asks);
    const first = fresh[0];
    if (!first || !allowed) return;
    const gen = this.generations.get(sessionId) ?? 0;
    const more = fresh.length > 1 ? ` (+${fresh.length - 1} more)` : "";
    const sent = await this.deps.send(
      event,
      `${first.title}${more}`,
      yaAskKey(first),
    );
    if (!sent) return;
    const stale = (this.generations.get(sessionId) ?? 0) !== gen;
    const current = this.sessions.get(sessionId);
    if (current && !stale) {
      current.shown = true;
    } else if (this.deps.allowed(sessionId)) {
      // Answered or turn resumed while the push was on its way.
      await this.deps.dismiss(sessionId);
    }
  }

  /** The session works again, so its question was answered or withdrawn. */
  async turnStarted(sessionId: string): Promise<void> {
    this.bumpGeneration(sessionId);
    const known = this.sessions.get(sessionId);
    if (!known?.shown) return;
    known.shown = false;
    if (this.deps.allowed(sessionId)) await this.deps.dismiss(sessionId);
  }

  clear(): void {
    this.sessions.clear();
    this.generations.clear();
  }
}
