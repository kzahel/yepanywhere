import { createHash, randomUUID } from "node:crypto";
import {
  DEFAULT_PROJECT_BOSS_ASK_MINUTES,
  DEFAULT_PROJECT_BOSS_DONE_MINUTES,
  DEFAULT_PROJECT_BOSS_NEWS_MINUTES,
  DEFAULT_PROJECT_BOSS_PROMPTS,
  fromUrlProjectId,
  type InputRequest,
  type ProjectBossAnswer,
  PROJECT_BOSS_COMMAND,
  PROJECT_BOSS_JOINED_TEXT,
  PROJECT_BOSS_NEWS_TEXT,
  PROJECT_BOSS_START_TEXT,
  type ProjectBossMember,
  type ProjectBossMembership,
  type ProjectBossPending,
  type ProjectBossTold,
  type ProjectBossPromptKey,
  type ProjectBossReport,
  type ProjectBossRoster,
  type ProjectBossSettings,
  type SlashCommand,
  type UrlProjectId,
  wrapProjectBossNote,
} from "@yep-anywhere/shared";
import { formatDirectAnswer } from "@yep-anywhere/shared/transcript/askPointers";
import {
  type AgentApiReach,
  bossApiInstructions,
} from "../agent-api/command-instructions.js";
import { getLogger } from "../logging/logger.js";
import {
  sessionMarkedDone,
  type SessionMetadataService,
} from "../metadata/SessionMetadataService.js";
import {
  normalizeSlashCommandName,
  parseSlashCommandSubmission,
} from "../sdk/slashCommandEmulation.js";
import type { UserMessage } from "../sdk/types.js";
import { isAutomaticSessionResumeAllowed } from "../sessions/resume-exemption.js";
import type { BusEvent, EventBus } from "../watcher/EventBus.js";
import {
  type PendingAsk,
  type PendingDone,
  SessionTurns,
  type TurnOutcome,
} from "./project-boss-asks.js";
import { asksDue, BossWakes, dueAfter } from "./project-boss-wakes.js";
import type { SessionWakeDeliveryResult } from "./SessionWakeService.js";

/** Longest roster written into a prompt; the rest is counted. */
const MAX_LISTED_SESSIONS = 60;
const MAX_LISTED_TITLE = 120;
const MAX_LISTED_PROMPT = 240;
/** Kept for a boss that hears nothing for long; the newest say the most. */
const MAX_OWED_ANSWERS = 50;
/** Without another addition for this long, the boss is told of them all. */
export const JOINED_QUIET_MS = 20_000;
/** A turn that starts this soon after another carries on the same work. */
const TURN_GAP_MS = 5_000;
/** Lets a restarted server find the sessions that kept running. */
const RESUME_NEWS_MS = 30_000;

export interface BossSessionFacts {
  projectId: UrlProjectId;
  updatedAt?: string;
  provider?: string;
  title?: string;
  /** Where the harness saves the session, on this server. */
  transcript?: string;
  /** YA's readable copy of the conversation, where the harness allows one. */
  conversation?: string;
}

export interface ProjectBossServiceDeps {
  metadata: Pick<
    SessionMetadataService,
    | "getMetadata"
    | "updateMetadata"
    | "getProjectBossSessionIds"
    | "onAutomationPauseChanged"
  >;
  settings(): ProjectBossSettings | undefined;
  eventBus?: Pick<EventBus, "emit">;
  projectName(projectId: UrlProjectId): string;
  /** Sessions this one created through the API on this server. */
  createdSessions(sessionId: string): string[];
  describe(sessionId: string): Promise<BossSessionFacts | undefined>;
  /** Brings the listed conversation copies up to date, in the background. */
  refreshConversations(sessionIds: readonly string[]): void;
  /** Live state in words, or undefined while the session has no process. */
  liveState(sessionId: string): string | undefined;
  lastContentTime?(sessionId: string): Date | null | undefined;
  promptCacheExpiresAt?(sessionId: string): number | undefined;
  /** The approval or question its process waits on. */
  pendingRequest(sessionId: string): InputRequest | null | undefined;
  /** Its process works, or has input waiting to be read. */
  busy(sessionId: string): boolean;
  deliver(
    sessionId: string,
    message: UserMessage,
    /** Asked last thing before the message is queued. */
    wanted: () => boolean,
  ): Promise<SessionWakeDeliveryResult>;
  /** Whether a delivered message still waits in YA's queue. */
  queued(sessionId: string, tempId: string): boolean;
  /** Takes back a delivered message that still waits in YA's queue. */
  cancel(sessionId: string, tempId: string): void;
}

/** A note on a message its provider has not read, and what it tells. */
interface HeldNews {
  id: string;
  /** The boss's instructions once it has read this. */
  told?: ProjectBossTold;
  asks: PendingAsk[];
  /** It brings additions that were to be told soon. */
  joinedDue?: number;
}

export class ProjectBossError extends Error {
  constructor(
    readonly status: 403 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "ProjectBossError";
  }
}

/**
 * Owns which session is each project's boss, which sessions are under it, and
 * what the boss still has to be told. Contract: topics/project-boss.md.
 */
export class ProjectBossService {
  /** Last described facts, for prompts composed while a message is sent. */
  private readonly facts = new Map<string, BossSessionFacts>();
  /** The message each menu-made boss was started with, to take it back. */
  private readonly starts = new Map<string, string>();
  /** The one note per session on a message its provider has not read. */
  private readonly held = new Map<string, HeldNews>();
  /** When each boss is to hear of the sessions added to it. */
  private readonly joinedDue = new Map<string, number>();
  /** When each boss first lost a session it has not heard of losing. */
  private readonly leftSince = new Map<string, number>();
  /** Which boss has heard of an ask, while it waits. */
  private readonly toldOf = new WeakMap<PendingAsk, string>();
  private readonly wakes = new BossWakes({
    dueAt: (bossId) => this.dueAt(bossId),
    busy: (bossId) => this.deps.busy(bossId),
    post: (bossId, tempId, wanted) =>
      this.post(bossId, this.wakeText(bossId), tempId, wanted, "project-boss"),
    queued: (bossId, tempId) => this.deps.queued(bossId, tempId),
    cancel: (bossId, tempId) => this.deps.cancel(bossId, tempId),
  });
  private readonly turns = new SessionTurns({
    pendingRequest: (sessionId) => this.deps.pendingRequest(sessionId),
    askChanged: (sessionId) => this.scheduleFor(this.bossOf(sessionId)),
    turnEnded: (sessionId, outcome) => this.turnEnded(sessionId, outcome),
    turnStarted: (sessionId) =>
      this.dropReport(
        this.bossOf(sessionId),
        sessionId,
        Date.now() - TURN_GAP_MS,
      ),
  });
  /** The report that a session's latest one replaced. */
  private readonly replaced = new Map<string, ProjectBossReport>();
  private disposed = false;
  private newsResumed = false;
  private resuming?: NodeJS.Timeout;
  private lastRead = 0;

  private readonly unsubscribePause: () => void;

  constructor(private readonly deps: ProjectBossServiceDeps) {
    this.unsubscribePause = deps.metadata.onAutomationPauseChanged(
      (id, done) => {
        if (!this.enabled) return;
        if (this.leads(id)) this.wakes.schedule(id);
        if (done === undefined) return;
        const bossId = this.bossOf(id);
        if (!bossId) return;
        this.announce(id, deps.metadata.getMetadata(id)?.projectBoss ?? null);
        const pending = this.pending(bossId);
        if (pending.start === "first") return;
        const changes = pending.usageChanges ?? [];
        const since =
          changes.find((change) => change.sessionId === id)?.since ??
          Date.now();
        void this.writePending(bossId, {
          ...pending,
          usageChanges: [
            ...changes.filter((change) => change.sessionId !== id),
            { sessionId: id, since, done },
          ],
        });
        this.wakes.schedule(bossId);
      },
    );
  }

  private isDone(sessionId: string): boolean {
    return sessionMarkedDone(this.deps.metadata.getMetadata(sessionId));
  }

  private get enabled(): boolean {
    return this.deps.settings()?.enabled === true;
  }

  private assertEnabled(): void {
    if (!this.enabled)
      throw new ProjectBossError(403, "Project boss sessions are turned off");
  }

  /** Current relations. An archived session is neither a boss nor under one. */
  private relations() {
    const bosses = new Map<UrlProjectId, string>();
    const members = new Map<string, UrlProjectId>();
    const claimed = new Set<string>();
    const removed: string[] = [];
    // Created by a project's boss, which counts even while it is archived.
    const created = new Map<string, UrlProjectId>();
    for (const sessionId of this.deps.metadata.getProjectBossSessionIds()) {
      const metadata = this.deps.metadata.getMetadata(sessionId);
      const relation = metadata?.projectBoss;
      if (!relation) continue;
      claimed.add(sessionId);
      if (relation.role === "boss")
        for (const child of this.deps.createdSessions(sessionId))
          created.set(child, relation.projectId);
      if (relation.role === "removed") removed.push(sessionId);
      if (metadata.isArchived) continue;
      if (relation.role === "boss") bosses.set(relation.projectId, sessionId);
      else if (relation.role === "member")
        members.set(sessionId, relation.projectId);
    }
    for (const [child, projectId] of created)
      if (
        !claimed.has(child) &&
        !this.deps.metadata.getMetadata(child)?.isArchived
      )
        members.set(child, projectId);
    return { bosses, members, removed, created };
  }

  /** The session's facts, once it is known that its part may change. */
  private async changeable(sessionId: string): Promise<BossSessionFacts> {
    this.assertEnabled();
    const facts = await this.describe(sessionId);
    this.assertEnabled();
    if (!facts) throw new ProjectBossError(404, "Session not found");
    if (this.deps.metadata.getMetadata(sessionId)?.isArchived)
      throw new ProjectBossError(409, "This session is archived");
    return facts;
  }

  private async describe(
    sessionId: string,
  ): Promise<BossSessionFacts | undefined> {
    const facts = await this.deps.describe(sessionId);
    if (facts) this.facts.set(sessionId, facts);
    return facts;
  }

  /** Facts not known yet; a new session's transcript appears after it starts. */
  private async learn(sessionIds: readonly string[]): Promise<void> {
    await Promise.all(
      sessionIds
        .filter((id) => {
          const facts = this.facts.get(id);
          return (
            !facts ||
            (!facts.transcript && this.deps.liveState(id) !== undefined)
          );
        })
        .map((id) => this.describe(id)),
    );
  }

  /** Before a prompt that lists a project's sessions is composed. */
  private learnMembers(projectId: UrlProjectId): Promise<void> {
    return this.learn(this.membersOf(projectId));
  }

  private title(sessionId: string): string | undefined {
    const metadata = this.deps.metadata.getMetadata(sessionId);
    return (
      metadata?.customTitle ??
      this.facts.get(sessionId)?.title ??
      metadata?.initialPrompt?.trim().split("\n")[0]
    );
  }

  private rosterTitle(sessionId: string) {
    const title = this.title(sessionId);
    return this.deps.metadata.getMetadata(sessionId)?.customTitle
      ? { title, hasTitleOverride: true as const }
      : { title };
  }

  private workerUpdatedAt(sessionId: string): string | undefined {
    const saved = this.facts.get(sessionId)?.updatedAt;
    const content = this.deps.lastContentTime?.(sessionId);
    return content && content.getTime() > (Date.parse(saved ?? "") || 0)
      ? content.toISOString()
      : saved;
  }

  async roster(): Promise<ProjectBossRoster> {
    if (this.enabled) await this.recordCreated();
    this.lastRead = Math.max(this.lastRead + 1, Date.now());
    const asOf = this.lastRead;
    if (!this.enabled) return { enabled: false, bosses: [], members: [], asOf };
    const { bosses, members, removed } = this.relations();
    this.resumeNews(bosses.values());
    await this.learn([...bosses.values(), ...members.keys()]);
    return {
      enabled: true,
      bosses: [...bosses].map(([projectId, sessionId]) => ({
        projectId,
        sessionId,
        ...this.rosterTitle(sessionId),
      })),
      members: [...members].map(
        ([sessionId, projectId]): ProjectBossMember => ({
          projectId,
          sessionId,
          sessionProjectId: this.facts.get(sessionId)?.projectId,
          updatedAt: this.workerUpdatedAt(sessionId),
          ...this.rosterTitle(sessionId),
          ...(this.isDone(sessionId) && { done: true as const }),
          ...(this.isUntold(bosses.get(projectId), sessionId) && {
            pending: true as const,
          }),
        }),
      ),
      removed,
      asOf,
    };
  }

  /** Makes a session its project's boss and starts it on that work. */
  async makeBoss(sessionId: string): Promise<void> {
    const facts = await this.changeable(sessionId);
    const current = this.relations().bosses.get(facts.projectId);
    // Asked twice: the first request already started it.
    if (current === sessionId) return;
    if (current)
      throw new ProjectBossError(409, "This project already has a boss");
    await this.recordBoss(sessionId, facts.projectId);
    await this.learnMembers(facts.projectId);
    const tempId = `project-boss-${randomUUID()}`;
    this.starts.set(sessionId, tempId);
    const wanted = () =>
      this.enabled &&
      this.isBoss(sessionId) &&
      this.starts.get(sessionId) === tempId;
    await this.post(sessionId, PROJECT_BOSS_START_TEXT, tempId, wanted);
  }

  /** Sends a boss a short message of its own, for its note to go with. */
  private async post(
    sessionId: string,
    text: string,
    tempId: string,
    wanted: () => boolean,
    /** Absent for a message the user's own click sends. */
    automaticSource?: UserMessage["automaticSource"],
  ): Promise<boolean> {
    // The note stays owed if this fails, and goes with whatever message the
    // session gets next.
    const result = await this.deps
      .deliver(
        sessionId,
        {
          text,
          tempId,
          automaticSource,
          metadata: {
            deliveryIntent: "deferred",
            origin: "user",
            serverReceivedAt: new Date().toISOString(),
          },
        },
        wanted,
      )
      .catch((error: unknown) => ({
        accepted: false as const,
        error: error instanceof Error ? error.message : String(error),
      }));
    if (!result.accepted && wanted())
      getLogger().warn(
        { sessionId, reason: result.error },
        "PROJECT_BOSS: message was not delivered; its note goes with the next one",
      );
    return result.accepted;
  }

  /** After a session starts, and on each read for one that was missed. */
  async recordCreated(): Promise<void> {
    if (!this.enabled) return;
    await Promise.all(
      [...this.relations().bosses].flatMap(([projectId, bossId]) =>
        this.keepCreated(bossId, projectId),
      ),
    );
  }

  /** Whether launches from this session get the boss's own defaults. */
  leads(sessionId: string): boolean {
    return (
      this.enabled &&
      this.isBoss(sessionId) &&
      !this.deps.metadata.getMetadata(sessionId)?.isArchived
    );
  }

  /** The sessions under a boss, from every project. */
  sessionsUnder(bossId: string): string[] {
    const projectId =
      this.deps.metadata.getMetadata(bossId)?.projectBoss?.projectId;
    if (!projectId || !this.leads(bossId))
      throw new ProjectBossError(
        403,
        "Only a project's boss session has sessions under it",
      );
    return this.membersOf(projectId);
  }

  private membersOf(projectId: UrlProjectId): string[] {
    return [...this.relations().members].flatMap(([id, project]) =>
      project === projectId ? [id] : [],
    );
  }

  private isBoss(sessionId: string): boolean {
    return (
      this.deps.metadata.getMetadata(sessionId)?.projectBoss?.role === "boss"
    );
  }

  /**
   * Records the sessions a boss created as members, so that list rows carry
   * it and the next boss keeps them.
   */
  private keepCreated(
    bossId: string,
    projectId: UrlProjectId,
    except?: string,
  ): Promise<void>[] {
    return this.deps
      .createdSessions(bossId)
      .filter(
        (id) =>
          id !== except && !this.deps.metadata.getMetadata(id)?.projectBoss,
      )
      .map((id) => this.write(id, { role: "member", projectId }));
  }

  /** Runs to its in-memory writes synchronously, so a send can rely on it. */
  private async recordBoss(
    sessionId: string,
    projectId: UrlProjectId,
  ): Promise<void> {
    // An archived former boss would become a second one if it were restored.
    const former = this.deps.metadata
      .getProjectBossSessionIds()
      .filter((id) => {
        const relation = this.deps.metadata.getMetadata(id)?.projectBoss;
        return (
          id !== sessionId &&
          relation?.role === "boss" &&
          relation.projectId === projectId
        );
      });
    const { start, ended, sent } = this.pending(sessionId);
    // Told before: it is boss already, or has yet to hear that it stopped.
    const before = this.isBoss(sessionId) || ended || sent?.ended;
    await Promise.all([
      ...former.flatMap((id) => [
        ...this.keepCreated(id, projectId, sessionId),
        this.write(id, null, null),
      ]),
      this.write(
        sessionId,
        { role: "boss", projectId },
        { start: start ?? (before ? "again" : "first"), sent },
      ),
    ]);
  }

  /** Puts a session under a project's boss, or under its next one. */
  async addMember(sessionId: string, projectId: UrlProjectId): Promise<void> {
    await this.changeable(sessionId);
    await this.join(sessionId, projectId);
  }

  /**
   * Puts a session under a project's boss as its creation is accepted, before
   * a process or transcript can describe it. The request was checked before
   * that, so turning the feature off meanwhile does not lose the choice.
   */
  async addCreated(sessionId: string, projectId: UrlProjectId): Promise<void> {
    if (this.deps.metadata.getMetadata(sessionId)?.projectBoss) return;
    await this.join(sessionId, projectId);
  }

  /** Whether new sessions can be put under a boss now. */
  get accepting(): boolean {
    return this.enabled;
  }

  private async join(
    sessionId: string,
    projectId: UrlProjectId,
  ): Promise<void> {
    // From here every change is made before the next request is handled.
    const { bosses, members } = this.relations();
    if ([...bosses.values()].includes(sessionId))
      throw new ProjectBossError(409, "A boss session cannot join another");
    const previous = members.get(sessionId);
    if (previous === projectId) return;
    await Promise.all([
      previous && this.tell(bosses.get(previous), "left", "joined", sessionId),
      this.write(sessionId, { role: "member", projectId }),
      this.tell(bosses.get(projectId), "joined", "left", sessionId),
    ]);
    const boss = bosses.get(projectId);
    if (boss) this.tellJoinedSoon(boss);
  }

  /** A boss, asked by the user, puts a session under itself or lets it go. */
  async setByBoss(
    bossId: string,
    sessionId: string,
    under: boolean,
  ): Promise<void> {
    await this.changeable(sessionId);
    const projectId =
      this.deps.metadata.getMetadata(bossId)?.projectBoss?.projectId;
    if (!projectId || !this.leads(bossId))
      throw new ProjectBossError(
        403,
        "Only a project's boss session can put sessions under itself",
      );
    const { bosses, members, created } = this.relations();
    const current = members.get(sessionId);
    if (!under && current !== projectId) return;
    if ([...bosses.values()].includes(sessionId))
      throw new ProjectBossError(409, "That session is a boss itself");
    if (current && current !== projectId && bosses.has(current))
      throw new ProjectBossError(
        409,
        "That session is under another boss; the user can move it",
      );
    const { joined, left, reports, answers, ...rest } = this.pending(bossId);
    const without = (list?: string[]) => list?.filter((id) => id !== sessionId);
    await Promise.all([
      this.write(
        sessionId,
        under
          ? { role: "member", projectId }
          : created.has(sessionId)
            ? { role: "removed", projectId }
            : null,
      ),
      // It did this itself, so there is nothing to tell it.
      this.writePending(bossId, {
        ...rest,
        joined: without(joined),
        left: without(left),
        reports: under ? reports : withoutReport(reports, sessionId),
        answers: under ? answers : withoutReport(answers, sessionId),
        usageChanges: under
          ? rest.usageChanges
          : rest.usageChanges?.filter(
              (change) => change.sessionId !== sessionId,
            ),
      }),
    ]);
    this.wakes.schedule(bossId);
  }

  /**
   * Being put under a boss asks something of it, so it is told without waiting
   * for the user to write; the quiet time makes several additions one message.
   */
  private tellJoinedSoon(bossId: string): void {
    // A new boss has its own first message.
    if (this.pending(bossId).start === "first") return;
    // Starts over, also when its message already waits for the turn to end.
    this.wakes.takeBack(bossId);
    this.joinedDue.set(bossId, Date.now() + JOINED_QUIET_MS);
    this.wakes.schedule(bossId);
  }

  /** A deliberate turn ends the pause but keeps the ban on cold starts.
   * Recheck at admission in case the live process has since gone away. */
  private canWake(bossId: string): boolean {
    const metadata = this.deps.metadata.getMetadata(bossId);
    return this.deps.liveState(bossId) !== undefined
      ? !metadata?.automationPausedUntilUserTurn
      : isAutomaticSessionResumeAllowed(metadata);
  }

  /** When a boss is next to hear from YA without the user writing. */
  private dueAt(bossId: string): number | undefined {
    // Behind an unread note this is asked again once that one is settled.
    if (!this.leads(bossId) || this.held.has(bossId)) {
      this.wakes.cacheDeadline(bossId, undefined);
      return undefined;
    }
    const { start, joined, left, reports, usageChanges } = this.unsent(bossId);
    const joinedDue =
      start || joined?.length ? this.joinedDue.get(bossId) : undefined;
    const due = joinedDue === undefined ? [] : [joinedDue];
    let expiry: number | undefined;
    if (start !== "first" && this.canWake(bossId)) {
      const {
        askAfterMinutes = DEFAULT_PROJECT_BOSS_ASK_MINUTES,
        doneAfterMinutes = DEFAULT_PROJECT_BOSS_DONE_MINUTES,
        newsAfterMinutes = DEFAULT_PROJECT_BOSS_NEWS_MINUTES,
      } = this.deps.settings() ?? {};
      const untoldDones = this.untoldDones(bossId);
      const doneAllSessions = new Set(
        untoldDones
          .filter((done) => done.scope === "all")
          .map(({ sessionId }) => sessionId),
      );
      due.push(
        ...asksDue(this.untoldAsks(bossId), askAfterMinutes),
        ...untoldDones.flatMap((done) =>
          done.scope === "all" ? dueAfter(done.since, doneAfterMinutes) : [],
        ),
      );
      const news = [
        ...asksDue(this.untoldAsks(bossId, "asyncAsk"), newsAfterMinutes),
        ...untoldDones.flatMap((done) =>
          done.scope === "step" ? dueAfter(done.since, newsAfterMinutes) : [],
        ),
        ...(usageChanges ?? []).flatMap(({ sessionId, since }) =>
          this.bossOf(sessionId) === bossId
            ? dueAfter(since, newsAfterMinutes)
            : [],
        ),
        ...(reports ?? []).flatMap(({ sessionId, since, outcome }) =>
          this.bossOf(sessionId) === bossId &&
          !(outcome === "ended" && doneAllSessions.has(sessionId))
            ? dueAfter(since, newsAfterMinutes)
            : [],
        ),
      ];
      if (left?.length)
        news.push(...dueAfter(this.lostSince(bossId), newsAfterMinutes));
      else this.leftSince.delete(bossId);
      due.push(...news);
      if (
        news.length &&
        this.deps.liveState(bossId) === "idle" &&
        !this.deps.busy(bossId)
      )
        expiry = this.deps.promptCacheExpiresAt?.(bossId);
    }
    due.push(...this.wakes.cacheDeadline(bossId, expiry));
    return due.length ? Math.min(...due) : undefined;
  }

  /** The start of the wait, which a restarted server counts again. */
  private lostSince(bossId: string): number {
    const since = this.leftSince.get(bossId) ?? Date.now();
    this.leftSince.set(bossId, since);
    return since;
  }

  private wakeText(bossId: string): string {
    const { start, joined, left, reports, usageChanges } = this.unsent(bossId);
    if (start === "first") return PROJECT_BOSS_START_TEXT;
    return joined?.length &&
      !left?.length &&
      !reports?.length &&
      !usageChanges?.length &&
      !this.untoldAsks(bossId).length &&
      !this.untoldAsks(bossId, "asyncAsk").length &&
      !this.untoldDones(bossId).length
      ? PROJECT_BOSS_JOINED_TEXT
      : PROJECT_BOSS_NEWS_TEXT;
  }

  private bossOf(sessionId: string): string | undefined {
    if (!this.enabled) return undefined;
    const { bosses, members } = this.relations();
    const projectId = members.get(sessionId);
    return projectId && bosses.get(projectId);
  }

  private scheduleFor(bossId: string | undefined): void {
    if (bossId) this.wakes.schedule(bossId);
  }

  private untoldAsks(
    bossId: string,
    kind: "ask" | "asyncAsk" = "ask",
  ): PendingAsk[] {
    const projectId =
      this.deps.metadata.getMetadata(bossId)?.projectBoss?.projectId;
    if (!projectId) return [];
    return this.membersOf(projectId).flatMap((id) => {
      const ask = this.turns[kind](id);
      return ask && this.toldOf.get(ask) !== bossId ? [ask] : [];
    });
  }

  private untoldDones(bossId: string): PendingDone[] {
    const projectId =
      this.deps.metadata.getMetadata(bossId)?.projectBoss?.projectId;
    if (!projectId) return [];
    return this.membersOf(projectId).flatMap((id) => {
      const done = this.turns.done(id);
      return done && this.toldOf.get(done) !== bossId ? [done] : [];
    });
  }

  /** Every event of this server's sessions; only those under a boss count. */
  observe(event: BusEvent): void {
    // Sessions a stopping server lets go of look as if they had ended.
    if (this.disposed) return;
    this.turns.observe(event);
    switch (event.type) {
      case "session-updated": {
        // A native title can arrive after the first roster read. Keep the
        // cached facts current even while a custom title takes precedence.
        const facts = this.facts.get(event.sessionId);
        if (facts && (event.title !== undefined || event.updatedAt))
          this.facts.set(event.sessionId, {
            ...facts,
            ...(event.title !== undefined && {
              title: event.title ?? undefined,
            }),
            ...(event.updatedAt &&
              Date.parse(event.updatedAt) >
                (Date.parse(facts.updatedAt ?? "") || 0) && {
                updatedAt: event.updatedAt,
              }),
          });
        break;
      }
      case "process-terminated":
      case "session-aborted":
        if (this.leads(event.sessionId))
          this.wakes.processEnded(event.sessionId);
        break;
      case "process-state-changed":
        if (event.activity === "idle" && this.leads(event.sessionId))
          this.wakes.rested(event.sessionId);
        break;
      case "session-metadata-changed":
        // describe() can return a title with the override already applied.
        // On clear, relearn the native title even for a stopped session.
        if (event.title !== undefined && !event.title)
          this.facts.delete(event.sessionId);
        // Archiving takes a boss, or a session with news, out of this.
        if (event.archived === undefined || !this.enabled) break;
        for (const bossId of [
          event.sessionId,
          ...this.relations().bosses.values(),
        ])
          this.wakes.schedule(bossId);
        break;
    }
  }

  private turnEnded(sessionId: string, outcome: TurnOutcome): void {
    const bossId = this.bossOf(sessionId);
    if (!bossId) return;
    const { reports, ...pending } = this.pending(bossId);
    // A start still owed lists the sessions as they are when it is sent.
    if (pending.start === "first") return;
    const at = Date.now();
    const earlier = reports?.find((report) => report.sessionId === sessionId);
    if (earlier) this.replaced.set(sessionId, earlier);
    else this.replaced.delete(sessionId);
    const since = earlier?.since ?? at;
    void this.writePending(bossId, {
      ...pending,
      reports: [
        ...withoutReport(reports, sessionId),
        { sessionId, since, at, ...outcome },
      ],
    });
    this.wakes.schedule(bossId);
  }

  /** Forgets a report that is no news, or only one from after `after`. */
  private dropReport(
    bossId: string | undefined,
    sessionId: string,
    after = 0,
  ): void {
    if (!bossId) return;
    // Without a holder, what is marked sent was lost with an earlier server.
    const { sent, reports, ...pending }: ProjectBossPending = this.held.has(
      bossId,
    )
      ? this.pending(bossId)
      : this.unsent(bossId);
    const report = [...(reports ?? []), ...(sent?.reports ?? [])].find(
      (entry) => entry.sessionId === sessionId,
    );
    if (!report || report.at < after) return;
    // An earlier ending in the same report is still news.
    const { sessionId: id, since } = report;
    const kept: ProjectBossReport[] =
      after && since < after
        ? [
            this.replaced.get(sessionId) ?? {
              sessionId: id,
              since,
              at: since,
              outcome: "ended",
            },
          ]
        : [];
    void this.writePending(bossId, {
      ...pending,
      sent: sent && {
        ...sent,
        reports: sent.reports?.filter(
          (entry) => entry.sessionId !== sessionId || entry.at < after,
        ),
      },
      reports: [...withoutReport(reports, sessionId), ...kept],
    });
    this.wakes.schedule(bossId);
  }

  /** The boss has just read a session through the API, so it knows. */
  looked(callerId: string, sessionId: string): void {
    if (!this.leads(callerId) || this.bossOf(sessionId) !== callerId) return;
    for (const ask of [
      this.turns.ask(sessionId),
      this.turns.asyncAsk(sessionId),
      this.turns.done(sessionId),
    ])
      if (ask) this.toldOf.set(ask, callerId);
    this.dropReport(callerId, sessionId);
    this.wakes.schedule(callerId);
  }

  /**
   * The user answered a session's question where the boss had passed it on. The
   * session has the answer already, so this never starts a turn of the boss's.
   */
  async noteDirectAnswer(answer: ProjectBossAnswer): Promise<boolean> {
    this.assertEnabled();
    const bossId = this.bossOf(answer.sessionId);
    if (!bossId) return false;
    const pending = this.pending(bossId);
    // Its first message lists the sessions as they are by then.
    if (pending.start === "first") return false;
    await this.writePending(bossId, {
      ...pending,
      answers: mergeAnswers(pending.answers, [answer]),
    });
    return true;
  }

  /** A keepalive can establish the first warm shelf without a turn ending. */
  cacheRefreshed(sessionId: string): void {
    if (this.leads(sessionId)) this.wakes.schedule(sessionId);
  }

  /** After the server starts, also when nobody opens the roster. */
  resumeSoon(): void {
    this.resuming = setTimeout(() => {
      try {
        if (this.enabled) this.resumeNews(this.relations().bosses.values());
      } catch (error) {
        getLogger().warn({ err: error }, "PROJECT_BOSS: news was not resumed");
      }
    }, RESUME_NEWS_MS);
    this.resuming.unref();
  }

  /** The server stops; what is owed is stored. */
  dispose(): void {
    this.disposed = true;
    this.unsubscribePause();
    clearTimeout(this.resuming);
    this.wakes.close();
  }

  /** What a stopped server still had to say. */
  private resumeNews(bossIds: Iterable<string>): void {
    if (this.newsResumed) return;
    this.newsResumed = true;
    for (const id of bossIds) {
      // Its wait began while this server ran.
      if (this.joinedDue.has(id)) continue;
      const { joined, sent } = this.pending(id);
      // `sent` was on a message that the stop may have lost unread.
      if (joined?.length || sent?.joined?.length || sent?.start)
        this.tellJoinedSoon(id);
      else this.wakes.schedule(id);
    }
  }

  /** The boss has not yet read a note that names this session. */
  private isUntold(bossId: string | undefined, sessionId: string): boolean {
    if (!bossId) return false;
    const { sent, ...owed } = this.pending(bossId);
    return [owed, sent].some(
      (note) => note?.start === "first" || note?.joined?.includes(sessionId),
    );
  }

  /** Ends whichever part this session has; every session keeps running. */
  async end(sessionId: string): Promise<void> {
    this.assertEnabled();
    const { bosses, members, created } = this.relations();
    const relation = this.deps.metadata.getMetadata(sessionId)?.projectBoss;
    if (relation?.role === "boss") {
      this.wakes.takeBack(sessionId);
      const { start: owed, sent } = this.pending(sessionId);
      const saved = Promise.all([
        ...this.keepCreated(sessionId, relation.projectId),
        this.write(
          sessionId,
          null,
          owed === "first" ? { sent } : { ended: true, sent },
        ),
      ]);
      const start = this.starts.get(sessionId);
      if (start) this.deps.cancel(sessionId, start);
      await saved;
      return;
    }
    const projectId = members.get(sessionId);
    if (!projectId) return;
    await Promise.all([
      this.write(
        sessionId,
        created.has(sessionId) ? { role: "removed", projectId } : null,
      ),
      this.tell(bosses.get(projectId), "left", "joined", sessionId),
    ]);
  }

  /** Takes back what still waits when turned off; what is owed is kept. */
  settingsChanged(): void {
    if (this.enabled) {
      for (const bossId of this.relations().bosses.values())
        this.wakes.schedule(bossId);
      return;
    }
    for (const [sessionId, start] of this.starts)
      this.deps.cancel(sessionId, start);
    this.starts.clear();
    this.wakes.stop();
  }

  /** The boss lost its instructions; send them again with its next message. */
  compacted(sessionId: string): void {
    if (!this.isBoss(sessionId)) return;
    const project =
      this.deps.metadata.getMetadata(sessionId)?.projectBoss?.projectId;
    if (project && this.enabled)
      void this.learnMembers(project).catch((error: unknown) =>
        getLogger().warn(
          { sessionId, error },
          "PROJECT_BOSS: listed sessions could not be described",
        ),
      );
    const { start, sent, reports, usageChanges, answers } =
      this.pending(sessionId);
    if (!start && !sent?.start)
      void this.writePending(sessionId, {
        start: "again",
        sent,
        reports,
        usageChanges,
        answers,
      });
  }

  private pending(sessionId: string): ProjectBossPending {
    return this.deps.metadata.getMetadata(sessionId)?.projectBossPending ?? {};
  }

  /** Forgets a note its provider read, and owes one it never will again. */
  noteSettled(sessionId: string, note: string, read: boolean): void {
    const held = this.held.get(sessionId);
    if (held?.id !== note) return;
    this.held.delete(sessionId);
    const { sent: _read, ...owed } = this.pending(sessionId);
    if (!read) {
      void this.writePending(sessionId, this.unsent(sessionId));
      if (held.joinedDue !== undefined && !this.joinedDue.has(sessionId))
        this.joinedDue.set(sessionId, held.joinedDue);
      if (this.leads(sessionId)) this.wakes.lost(sessionId);
      return;
    }
    for (const ask of held.asks) this.toldOf.set(ask, sessionId);
    this.leftSince.delete(sessionId);
    void this.writePending(sessionId, {
      ...owed,
      ...(held.told && this.isBoss(sessionId) && { told: held.told }),
    });
    // Added while the boss had yet to read this note.
    if (owed.joined?.length) this.tellJoinedSoon(sessionId);
    else this.wakes.schedule(sessionId);
  }

  /** What is owed once the note on an unread message is lost with it. */
  private unsent(sessionId: string): Omit<ProjectBossPending, "sent" | "told"> {
    const { sent, told: _told, ...owed } = this.pending(sessionId);
    if (!sent) return owed;
    const reports = mergeReports(sent.reports, owed.reports);
    const usageChanges = mergeReports(sent.usageChanges, owed.usageChanges);
    const answers = mergeAnswers(sent.answers, owed.answers);
    if (this.isBoss(sessionId)) {
      const start =
        sent.start ?? (sent.ended && owed.start ? "again" : owed.start);
      if (start) return { start, reports, usageChanges, answers };
    } else if (sent.start === "first") {
      // Never told it was boss, so there is nothing to take back.
      return {};
    } else if (sent.start || sent.ended || owed.ended) {
      return { ended: true };
    }
    const without = (list: string[] = [], other: string[] = []) =>
      list.filter((id) => !other.includes(id));
    return {
      ended: sent.ended,
      joined: [
        ...without(sent.joined, owed.left),
        ...without(owed.joined, sent.left),
      ],
      left: [
        ...without(sent.left, owed.joined),
        ...without(owed.left, sent.joined),
      ],
      reports,
      usageChanges,
      answers,
    };
  }

  /**
   * Adds what a session is owed to a message on its way to the provider, and
   * turns a typed `/boss` into the start of a boss session. Synchronous: it
   * runs while the message is being sent.
   */
  prepareInput(
    sessionId: string,
    projectId: UrlProjectId,
    input: UserMessage,
    commands: readonly SlashCommand[] | null | undefined,
    apiReach: () => AgentApiReach,
  ): UserMessage {
    const { heldNote: carried, ...rest } = input;
    if (carried && carried.id === this.held.get(sessionId)?.id) {
      // Taken back unread by an interrupt, and sent again as it was.
      if (this.enabled) return input;
      this.noteSettled(sessionId, carried.id, false);
    }
    const held = this.held.has(sessionId);
    // Otherwise from a process that ended; its note is owed again.
    const message = carried
      ? { ...rest, text: input.text.replace(carried.block, () => "") }
      : input;
    const own = this.wakes.carries(sessionId, message.tempId);
    if (
      !this.enabled ||
      (message.automaticSource && message.automaticSource !== "project-boss") ||
      message.metadata?.hidden ||
      // An API caller's receipt promises that exactly its text was sent.
      message.metadata?.apiSubmissionId
    )
      return message;
    const text = this.startFromCommand(sessionId, projectId, message, commands);
    // A provider command has to stay the first thing in its message.
    if (text.startsWith("/") || message.queuedCompact) return message;
    const plain = text === message.text ? message : { ...message, text };
    // One note at a time, so they are heard in order.
    if (held) return plain;
    // One marked sent that nobody holds was lost when the server stopped.
    const owed = this.unsent(sessionId);
    const { note, ...news } = this.compose(
      sessionId,
      projectId,
      owed,
      apiReach,
    );
    if (!note) return plain;
    void this.writePending(sessionId, { sent: owed });
    const heldNote = {
      id: randomUUID(),
      block: wrapProjectBossNote(note, ""),
    };
    this.held.set(sessionId, {
      id: heldNote.id,
      joinedDue: this.joinedDue.get(sessionId),
      ...news,
    });
    this.joinedDue.delete(sessionId);
    // Any other message of YA's own is not needed, as this one tells it all.
    // The queue that one may wait in is being read now.
    if (!own) queueMicrotask(() => this.wakes.schedule(sessionId));
    return { ...message, text: heldNote.block + text, heldNote };
  }

  /** The message text, with `/boss` applied when this one starts a boss. */
  private startFromCommand(
    sessionId: string,
    projectId: UrlProjectId,
    message: UserMessage,
    commands: readonly SlashCommand[] | null | undefined,
  ): string {
    const { text, metadata } = message;
    const command = parseSlashCommandSubmission(text);
    if (
      command?.name !== PROJECT_BOSS_COMMAND ||
      // Only the superuser typing it: not another agent, not a limited user.
      (metadata?.origin ?? "user") !== "user" ||
      metadata?.sentByUser ||
      commands?.some(
        ({ name }) => normalizeSlashCommandName(name) === PROJECT_BOSS_COMMAND,
      )
    )
      return text;
    const current = this.relations().bosses.get(projectId);
    if (current && current !== sessionId) return text;
    void this.recordBoss(sessionId, projectId).catch(logFailure(sessionId));
    return command.argument.trim() || PROJECT_BOSS_START_TEXT;
  }

  private compose(
    sessionId: string,
    projectId: UrlProjectId,
    pending: ProjectBossPending,
    apiReach: () => AgentApiReach,
  ): Omit<HeldNews, "id"> & { note: string } {
    const relation = this.deps.metadata.getMetadata(sessionId)?.projectBoss;
    const project = relation?.projectId ?? projectId;
    const boss = relation?.role === "boss";
    const api = boss
      ? bossApiInstructions(apiReach(), project, {
          ...this.deps.settings(),
          provider: this.providerOf(sessionId),
        })
      : "";
    const told = boss
      ? {
          prompt: digest(this.template("start")),
          addition: digest(this.addition()),
          api: digest(api),
        }
      : undefined;
    const parts: string[] = [];
    if (pending.start) {
      const listed = this.membersOf(project);
      this.refreshCopies(listed);
      parts.push(
        this.prompt("start", project, this.list(listed, project), api),
      );
    } else {
      this.refreshCopies(pending.joined ?? []);
      const listed = (key: ProjectBossPromptKey, ids: string[] = []) =>
        ids.length ? [this.prompt(key, project, this.list(ids, project))] : [];
      parts.push(
        ...(pending.ended ? [this.prompt("ended", project)] : []),
        ...(told
          ? this.changedInstructions(sessionId, project, api, told)
          : []),
        ...listed("joined", pending.joined),
        ...listed("left", pending.left),
      );
    }
    // A new boss's roster says which sessions wait, and the rest is old.
    const tellsAsks = boss && pending.start !== "first";
    const asks = tellsAsks ? this.untoldAsks(sessionId) : [];
    const asyncAsks = tellsAsks ? this.untoldAsks(sessionId, "asyncAsk") : [];
    const dones = tellsAsks ? this.untoldDones(sessionId) : [];
    const news = this.news(
      project,
      asks,
      asyncAsks,
      dones,
      pending.start === "first" ? [] : pending.reports,
      pending.usageChanges,
      pending.answers,
    );
    if (boss && news) parts.push(this.prompt("news", project, news));
    return {
      note: parts.join("\n\n"),
      told,
      asks: [...asks, ...asyncAsks, ...dones],
    };
  }

  /** What the boss's instructions now say that it was last told otherwise. */
  private changedInstructions(
    sessionId: string,
    project: UrlProjectId,
    api: string,
    now: ProjectBossTold,
  ): string[] {
    const before = this.pending(sessionId).told;
    if (before?.prompt !== now.prompt) {
      const listed = this.membersOf(project);
      this.refreshCopies(listed);
      return [
        `Your instructions as boss have changed. These replace what you were told before. Go on from where you are; do not begin again with the sessions you already know:\n${this.prompt("start", project, this.list(listed, project), api)}`,
      ];
    }
    const addition = this.addition();
    return [
      ...(before.addition === now.addition
        ? []
        : [
            addition
              ? `The user changed what they add to your instructions. This replaces what they added before:\n${this.fill(addition, project)}`
              : "The user withdrew what they had added to your instructions.",
          ]),
      ...(before.api === now.api
        ? []
        : [
            `How you reach other sessions from here has changed. This replaces what you were told before:\n${api}`,
          ]),
    ];
  }

  /**
   * One entry per session: what it waits for, or how its last turn ended, and
   * under that what it asks without waiting and what the user answered it.
   */
  private news(
    projectId: UrlProjectId,
    asks: readonly PendingAsk[],
    asyncAsks: readonly PendingAsk[],
    dones: readonly PendingDone[],
    reports: readonly ProjectBossReport[] = [],
    usageChanges: ProjectBossPending["usageChanges"] = [],
    answers: readonly ProjectBossAnswer[] = [],
  ): string {
    const members = new Set(this.membersOf(projectId));
    const answered = answers.filter(({ sessionId }) => members.has(sessionId));
    const waiting = new Set(asks.map(({ sessionId }) => sessionId));
    const asking = new Map(
      asyncAsks.map(({ sessionId, text }) => [sessionId, text]),
    );
    const doneBySession = new Map(dones.map((done) => [done.sessionId, done]));
    const formatDone = (done: PendingDone) =>
      `${done.scope === "all" ? "Task" : "Step"} complete ${ago(done.since)}${done.summary && ` — ${done.summary}`}`;
    const entries: Array<{ sessionId: string; event?: string }> = [
      ...asks.map(({ sessionId, text, since }) => ({
        sessionId,
        event: `${text} (waiting since ${ago(since)})`,
      })),
      ...reports
        .filter(({ sessionId: id }) => members.has(id) && !waiting.has(id))
        .map(({ sessionId, at, outcome, detail }) => {
          const done = doneBySession.get(sessionId);
          return {
            sessionId,
            event:
              done && outcome === "ended"
                ? formatDone(done)
                : `${OUTCOMES[outcome]} ${ago(at)}${detail ? `: ${detail}` : ""}`,
          };
        }),
    ];
    const listed = new Set(entries.map(({ sessionId }) => sessionId));
    for (const done of dones) {
      if (!listed.has(done.sessionId)) {
        entries.push({ sessionId: done.sessionId, event: formatDone(done) });
        listed.add(done.sessionId);
      }
    }
    for (const sessionId of asking.keys())
      if (!listed.has(sessionId)) entries.push({ sessionId });
    const changes = new Map(
      usageChanges
        .filter((change) => members.has(change.sessionId))
        .map((change) => [change.sessionId, change.done]),
    );
    for (const sessionId of [
      ...changes.keys(),
      ...answered.map((answer) => answer.sessionId),
    ])
      if (!entries.some((entry) => entry.sessionId === sessionId))
        entries.push({ sessionId });
    this.refreshCopies(entries.map(({ sessionId }) => sessionId));
    return entries
      .map(({ sessionId, event }) => {
        const conversation = this.facts.get(sessionId)?.conversation;
        const asyncAsk = asking.get(sessionId);
        const waitingDone = waiting.has(sessionId)
          ? doneBySession.get(sessionId)
          : undefined;
        return [
          `${this.heading(sessionId)}${event ? `: ${event}` : ""}`,
          ...(changes.has(sessionId)
            ? [
                changes.get(sessionId)
                  ? "  Session marked Done. Stop polling unless the user asks or the session reopens."
                  : "  Reopened by a new prompt.",
              ]
            : []),
          ...(waitingDone ? [`  ${waitingDone.text}`] : []),
          ...(asyncAsk ? [`  ${asyncAsk}`] : []),
          ...answered
            .filter((answer) => answer.sessionId === sessionId)
            .map(
              ({ pointer, answer }) =>
                `  ${formatDirectAnswer(sessionId, pointer, answer)}`,
            ),
          ...(conversation ? [`  conversation: ${conversation}`] : []),
        ].join("\n");
      })
      .join("\n");
  }

  /** The boss opens them next, so they are read while it starts. */
  private refreshCopies(sessionIds: readonly string[]): void {
    const copied = sessionIds
      .slice(0, MAX_LISTED_SESSIONS)
      .filter((id) => this.facts.get(id)?.conversation);
    if (copied.length) this.deps.refreshConversations(copied);
  }

  private template(key: ProjectBossPromptKey): string {
    return (
      this.deps.settings()?.prompts?.[key] ?? DEFAULT_PROJECT_BOSS_PROMPTS[key]
    );
  }

  /** The user's own instructions, which follow the start prompt. */
  private addition(): string {
    return this.deps.settings()?.promptAddition?.trim() ?? "";
  }

  private prompt(
    key: ProjectBossPromptKey,
    projectId: UrlProjectId,
    sessions = "",
    api = "",
  ): string {
    const template = this.template(key);
    // An edited prompt without a placeholder still carries what it stands for.
    const missing = Object.entries({ api, sessions }).flatMap(([name, text]) =>
      text && !template.includes(`{{${name}}}`) ? [`{{${name}}}`] : [],
    );
    const addition = key === "start" ? this.addition() : "";
    return this.fill(
      [
        template,
        ...missing,
        ...(addition ? [`The user adds:\n${addition}`] : []),
      ].join("\n\n"),
      projectId,
      sessions,
      api,
    );
  }

  private fill(
    text: string,
    projectId: UrlProjectId,
    sessions = "",
    api = "",
  ): string {
    const project = `${this.deps.projectName(projectId)} (${fromUrlProjectId(projectId)}, projectId ${projectId})`;
    const values: Record<string, string> = { api, project, sessions };
    // In one pass, so nothing inside a value is taken for a placeholder.
    return text.replace(
      /\{\{(api|project|sessions)\}\}/g,
      (_, name) => values[name]!,
    );
  }

  private providerOf(sessionId: string): string | undefined {
    return (
      this.deps.metadata.getMetadata(sessionId)?.provider ??
      this.facts.get(sessionId)?.provider
    );
  }

  private heading(sessionId: string): string {
    const title = (this.title(sessionId) ?? "Untitled")
      .replace(/\s+/g, " ")
      .slice(0, MAX_LISTED_TITLE);
    const facts = [
      `session ${sessionId}`,
      this.providerOf(sessionId),
      this.isDone(sessionId)
        ? "Done"
        : (this.deps.liveState(sessionId) ?? "not running"),
    ];
    return `- ${title} (${facts.filter(Boolean).join(", ")})`;
  }

  private list(sessionIds: readonly string[], projectId: UrlProjectId): string {
    if (!sessionIds.length) return "(none yet)";
    const lines = sessionIds.slice(0, MAX_LISTED_SESSIONS).map((id) => {
      const title = this.title(id)?.replace(/\s+/g, " ") ?? "";
      const known = this.facts.get(id);
      const prompt = this.deps.metadata
        .getMetadata(id)
        ?.initialPrompt?.replace(/\s+/g, " ")
        .trim();
      const start = prompt?.slice(0, MAX_LISTED_PROMPT);
      return [
        this.heading(id),
        ...(prompt &&
        start &&
        !title.slice(0, MAX_LISTED_TITLE).startsWith(start)
          ? [
              `  first prompt: ${start}${prompt.length > start.length ? "…" : ""}`,
            ]
          : []),
        ...(known && known.projectId !== projectId
          ? [`  works in: ${fromUrlProjectId(known.projectId)}`]
          : []),
        ...(known?.conversation
          ? [`  conversation: ${known.conversation}`]
          : []),
        ...(known?.transcript ? [`  transcript: ${known.transcript}`] : []),
      ].join("\n");
    });
    const rest = sessionIds.length - lines.length;
    if (rest > 0) lines.push(`- and ${rest} more`);
    return lines.join("\n");
  }

  /** Owes the boss a roster change; the opposite unsent change cancels it. */
  private async tell(
    bossId: string | undefined,
    change: "joined" | "left",
    opposite: "joined" | "left",
    sessionId: string,
  ): Promise<void> {
    if (!bossId) return;
    const pending = this.pending(bossId);
    // A start still owed lists the roster as it is when it is sent.
    if (pending.start) return;
    const without = (list?: string[]) => list?.filter((id) => id !== sessionId);
    const next: ProjectBossPending = {
      ...pending,
      [opposite]: without(pending[opposite]),
    };
    if (!pending[opposite]?.includes(sessionId))
      next[change] = [...(without(pending[change]) ?? []), sessionId];
    if (change === "left") {
      next.reports = withoutReport(pending.reports, sessionId);
      next.answers = withoutReport(pending.answers, sessionId);
      next.usageChanges = pending.usageChanges?.filter(
        (item) => item.sessionId !== sessionId,
      );
    }
    const saved = this.writePending(bossId, next);
    this.wakes.schedule(bossId);
    await saved;
  }

  private async writePending(
    sessionId: string,
    pending: ProjectBossPending | null,
  ): Promise<void> {
    const { told, ...before } = this.pending(sessionId);
    const saved = this.deps.metadata
      .updateMetadata(sessionId, {
        projectBossPending: compact({ told, ...pending }),
      })
      .catch(logFailure(sessionId));
    const projectBoss = this.deps.metadata.getMetadata(sessionId)?.projectBoss;
    // The relation is the same, but the roster says who the boss knows of.
    if (
      projectBoss?.role === "boss" &&
      untoldKey(before) !== untoldKey(pending ?? {})
    )
      this.announce(sessionId, projectBoss);
    await saved;
  }

  private announce(
    sessionId: string,
    projectBoss: ProjectBossMembership | null,
  ): void {
    this.deps.eventBus?.emit({
      type: "session-metadata-changed",
      sessionId,
      projectBoss,
      timestamp: new Date().toISOString(),
    });
  }

  private async write(
    sessionId: string,
    projectBoss: ProjectBossMembership | null,
    projectBossPending?: ProjectBossPending | null,
  ): Promise<void> {
    const saved = this.deps.metadata.updateMetadata(sessionId, {
      projectBoss,
      projectBossPending: projectBossPending && compact(projectBossPending),
    });
    this.announce(sessionId, projectBoss);
    await saved;
  }
}

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

const OUTCOMES = {
  ended: "ended a turn",
  failed: "failed",
  stopped: "was stopped",
} as const satisfies Record<ProjectBossReport["outcome"], string>;

function ago(time: number): string {
  const minutes = Math.round((Date.now() - time) / 60_000);
  return minutes < 1
    ? "just now"
    : minutes < 120
      ? `${minutes} min ago`
      : `${Math.round(minutes / 60)} h ago`;
}

const withoutReport = <T extends { sessionId: string }>(
  reports: readonly T[] = [],
  sessionId: string,
) => reports.filter((report) => report.sessionId !== sessionId);

/** Later endings replace earlier ones, but keep how long they are news. */
function mergeReports<T extends { sessionId: string; since: number }>(
  earlier: readonly T[] = [],
  later: readonly T[] = [],
): T[] {
  return [
    ...earlier.filter(
      ({ sessionId }) =>
        !later.some((report) => report.sessionId === sessionId),
    ),
    ...later.map((report) => ({
      ...report,
      since:
        earlier.find(({ sessionId }) => sessionId === report.sessionId)
          ?.since ?? report.since,
    })),
  ];
}

/** A later answer to the same question replaces the earlier one. */
const mergeAnswers = (
  earlier: readonly ProjectBossAnswer[] = [],
  later: readonly ProjectBossAnswer[] = [],
): ProjectBossAnswer[] =>
  [
    ...earlier.filter(
      ({ sessionId, pointer }) =>
        !later.some(
          (answer) =>
            answer.sessionId === sessionId && answer.pointer === pointer,
        ),
    ),
    ...later,
  ].slice(-MAX_OWED_ANSWERS);

/** What decides which rows of the roster say Pending. */
const untoldKey = ({ start, joined, sent }: ProjectBossPending) =>
  JSON.stringify([start, joined ?? [], sent?.start, sent?.joined ?? []]);

/** The pending notes without empty parts, or null when nothing is left. */
function compact(
  pending: ProjectBossPending | null,
): ProjectBossPending | null {
  const kept = Object.entries(pending ?? {}).filter(([, value]) =>
    Array.isArray(value) ? value.length : value,
  );
  return kept.length ? Object.fromEntries(kept) : null;
}

const logFailure = (sessionId: string) => (error: unknown) => {
  getLogger().error(
    { err: error, sessionId },
    "PROJECT_BOSS: could not save the change",
  );
};
