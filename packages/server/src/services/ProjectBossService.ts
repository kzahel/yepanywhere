import { randomUUID } from "node:crypto";
import {
  DEFAULT_PROJECT_BOSS_PROMPTS,
  fromUrlProjectId,
  PROJECT_BOSS_COMMAND,
  PROJECT_BOSS_JOINED_TEXT,
  PROJECT_BOSS_START_TEXT,
  type ProjectBossMember,
  type ProjectBossMembership,
  type ProjectBossPending,
  type ProjectBossPromptKey,
  type ProjectBossRoster,
  type ProjectBossSettings,
  type SlashCommand,
  type UrlProjectId,
  wrapProjectBossNote,
} from "@yep-anywhere/shared";
import {
  type AgentApiReach,
  bossApiInstructions,
} from "../agent-api/command-instructions.js";
import { getLogger } from "../logging/logger.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import {
  normalizeSlashCommandName,
  parseSlashCommandSubmission,
} from "../sdk/slashCommandEmulation.js";
import type { UserMessage } from "../sdk/types.js";
import type { EventBus } from "../watcher/EventBus.js";
import type { SessionWakeDeliveryResult } from "./SessionWakeService.js";

/** Longest roster written into a prompt; the rest is counted. */
const MAX_LISTED_SESSIONS = 60;
const MAX_LISTED_TITLE = 120;
const MAX_LISTED_PROMPT = 240;
/** Without another addition for this long, the boss is told of them all. */
export const JOINED_QUIET_MS = 20_000;

export interface BossSessionFacts {
  projectId: UrlProjectId;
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
    "getMetadata" | "updateMetadata" | "getProjectBossSessionIds"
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
  deliver(
    sessionId: string,
    message: UserMessage,
    /** Asked last thing before the message is queued. */
    wanted: () => boolean,
  ): Promise<SessionWakeDeliveryResult>;
  /** Takes back a delivered message that still waits in YA's queue. */
  cancel(sessionId: string, tempId: string): void;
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
  private readonly held = new Map<string, string>();
  /** Per boss, the wait before it is told who joined, then that message. */
  private readonly joinNews = new Map<
    string,
    { timer: NodeJS.Timeout } | { tempId: string }
  >();
  private joinNewsResumed = false;
  private lastRead = 0;

  constructor(private readonly deps: ProjectBossServiceDeps) {}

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

  async roster(): Promise<ProjectBossRoster> {
    if (this.enabled) await this.recordCreated();
    this.lastRead = Math.max(this.lastRead + 1, Date.now());
    const asOf = this.lastRead;
    if (!this.enabled) return { enabled: false, bosses: [], members: [], asOf };
    const { bosses, members, removed } = this.relations();
    this.resumeJoinNews(bosses.values());
    await this.learn([...bosses.values(), ...members.keys()]);
    return {
      enabled: true,
      bosses: [...bosses].map(([projectId, sessionId]) => ({
        projectId,
        sessionId,
        title: this.title(sessionId),
      })),
      members: [...members].map(
        ([sessionId, projectId]): ProjectBossMember => ({
          projectId,
          sessionId,
          sessionProjectId: this.facts.get(sessionId)?.projectId,
          title: this.title(sessionId),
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
  ): Promise<void> {
    // The note stays owed if this fails, and goes with whatever message the
    // session gets next.
    const result = await this.deps
      .deliver(
        sessionId,
        {
          text,
          tempId,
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
    const { joined, left, ...rest } = this.pending(bossId);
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
      }),
    ]);
    if (!this.pending(bossId).joined?.length) this.dropJoinNews(bossId);
  }

  /**
   * Being put under a boss asks something of it, so it is told without waiting
   * for the user to write; the quiet time makes several additions one message.
   */
  private tellJoinedSoon(bossId: string): void {
    this.dropJoinNews(bossId);
    const timer = setTimeout(() => {
      this.joinNews.delete(bossId);
      void this.tellJoined(bossId);
    }, JOINED_QUIET_MS);
    timer.unref();
    this.joinNews.set(bossId, { timer });
  }

  private async tellJoined(bossId: string): Promise<void> {
    // Behind an unread note this starts over once that one is read.
    if (!this.leads(bossId) || this.held.has(bossId)) return;
    const { start, joined } = this.unsent(bossId);
    // A new boss has its own first message.
    if (start === "first" || (!start && !joined?.length)) return;
    const tempId = `project-boss-${randomUUID()}`;
    this.joinNews.set(bossId, { tempId });
    await this.post(bossId, PROJECT_BOSS_JOINED_TEXT, tempId, () => {
      const news = this.joinNews.get(bossId);
      return (
        this.leads(bossId) &&
        news !== undefined &&
        "tempId" in news &&
        news.tempId === tempId
      );
    });
  }

  /** Stops the wait, or takes back the message while it is in YA's queue. */
  private dropJoinNews(bossId: string): void {
    const news = this.joinNews.get(bossId);
    if (!news) return;
    this.joinNews.delete(bossId);
    if ("timer" in news) clearTimeout(news.timer);
    else this.deps.cancel(bossId, news.tempId);
  }

  /** What a stopped server still had to say, once somebody looks. */
  private resumeJoinNews(bossIds: Iterable<string>): void {
    if (this.joinNewsResumed) return;
    this.joinNewsResumed = true;
    for (const id of bossIds) {
      const { joined, sent } = this.pending(id);
      // `sent` was on a message that the stop may have lost unread.
      if ((joined?.length || sent?.joined?.length) && !this.joinNews.has(id))
        this.tellJoinedSoon(id);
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
      this.dropJoinNews(sessionId);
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

  /** Takes back the starts that still wait; what is owed waits as well. */
  turnedOff(): void {
    for (const [sessionId, start] of this.starts)
      this.deps.cancel(sessionId, start);
    this.starts.clear();
    for (const bossId of [...this.joinNews.keys()]) this.dropJoinNews(bossId);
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
    const { start, sent } = this.pending(sessionId);
    if (!start && !sent?.start)
      void this.writePending(sessionId, { start: "again", sent });
  }

  private pending(sessionId: string): ProjectBossPending {
    return this.deps.metadata.getMetadata(sessionId)?.projectBossPending ?? {};
  }

  /** Forgets a note its provider read, and owes one it never will again. */
  noteSettled(sessionId: string, note: string, read: boolean): void {
    if (this.held.get(sessionId) !== note) return;
    this.held.delete(sessionId);
    const { sent: _read, ...owed } = this.pending(sessionId);
    void this.writePending(sessionId, read ? owed : this.unsent(sessionId));
    // Added while the boss had yet to read this note.
    if (read && owed.joined?.length) this.tellJoinedSoon(sessionId);
  }

  /** What is owed once the note on an unread message is lost with it. */
  private unsent(sessionId: string): ProjectBossPending {
    const { sent, ...owed } = this.pending(sessionId);
    if (!sent) return owed;
    if (this.isBoss(sessionId)) {
      const start =
        sent.start ?? (sent.ended && owed.start ? "again" : owed.start);
      if (start) return { start };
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
    if (carried && carried.id === this.held.get(sessionId)) {
      // Taken back unread by an interrupt, and sent again as it was.
      if (this.enabled) return input;
      this.noteSettled(sessionId, carried.id, false);
    }
    const held = this.held.has(sessionId);
    // Otherwise from a process that ended; its note is owed again.
    const message = carried
      ? { ...rest, text: input.text.replace(carried.block, () => "") }
      : input;
    if (
      !this.enabled ||
      message.automaticSource ||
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
    const note = this.compose(sessionId, projectId, owed, apiReach);
    if (!note) return plain;
    void this.writePending(sessionId, { sent: owed });
    const heldNote = {
      id: randomUUID(),
      block: wrapProjectBossNote(note, ""),
    };
    this.held.set(sessionId, heldNote.id);
    const news = this.joinNews.get(sessionId);
    if (news && "tempId" in news && news.tempId === message.tempId)
      this.joinNews.delete(sessionId);
    // This message tells it, so its own is not needed. The queue that message
    // may wait in is being read now.
    else if (news) queueMicrotask(() => this.dropJoinNews(sessionId));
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
  ): string {
    const relation = this.deps.metadata.getMetadata(sessionId)?.projectBoss;
    const project = relation?.projectId ?? projectId;
    if (pending.start) {
      const listed = this.membersOf(project);
      this.refreshCopies(listed);
      return this.prompt("start", project, listed, apiReach());
    }
    this.refreshCopies(pending.joined ?? []);
    return [
      pending.ended && this.prompt("ended", project),
      pending.joined?.length && this.prompt("joined", project, pending.joined),
      pending.left?.length && this.prompt("left", project, pending.left),
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  /** The boss opens them next, so they are read while it starts. */
  private refreshCopies(sessionIds: readonly string[]): void {
    const copied = sessionIds
      .slice(0, MAX_LISTED_SESSIONS)
      .filter((id) => this.facts.get(id)?.conversation);
    if (copied.length) this.deps.refreshConversations(copied);
  }

  private prompt(
    key: ProjectBossPromptKey,
    projectId: UrlProjectId,
    sessionIds?: readonly string[],
    apiReach?: AgentApiReach,
  ): string {
    const template =
      this.deps.settings()?.prompts?.[key] ?? DEFAULT_PROJECT_BOSS_PROMPTS[key];
    const sessions = sessionIds ? this.list(sessionIds, projectId) : "";
    const project = `${this.deps.projectName(projectId)} (${fromUrlProjectId(projectId)}, projectId ${projectId})`;
    const api = apiReach
      ? bossApiInstructions(
          apiReach,
          projectId,
          this.deps.settings()?.messagePrefix,
        )
      : "";
    // An edited prompt without a placeholder still carries what it stands for.
    const missing = Object.entries({ api, sessions }).flatMap(([name, text]) =>
      text && !template.includes(`{{${name}}}`) ? [`{{${name}}}`] : [],
    );
    const addition =
      key === "start" ? this.deps.settings()?.promptAddition?.trim() : "";
    return [
      template,
      ...missing,
      ...(addition ? [`The user adds:\n${addition}`] : []),
    ]
      .join("\n\n")
      .replaceAll("{{api}}", () => api)
      .replaceAll("{{project}}", () => project)
      .replaceAll("{{sessions}}", () => sessions);
  }

  private list(sessionIds: readonly string[], projectId: UrlProjectId): string {
    if (!sessionIds.length) return "(none yet)";
    const lines = sessionIds.slice(0, MAX_LISTED_SESSIONS).map((id) => {
      const title = (this.title(id) ?? "Untitled")
        .replace(/\s+/g, " ")
        .slice(0, MAX_LISTED_TITLE);
      const provider =
        this.deps.metadata.getMetadata(id)?.provider ??
        this.facts.get(id)?.provider;
      const facts = [
        `session ${id}`,
        provider,
        this.deps.liveState(id) ?? "not running",
      ];
      const known = this.facts.get(id);
      const prompt = this.deps.metadata
        .getMetadata(id)
        ?.initialPrompt?.replace(/\s+/g, " ")
        .trim();
      const start = prompt?.slice(0, MAX_LISTED_PROMPT);
      return [
        `- ${title} (${facts.filter(Boolean).join(", ")})`,
        ...(prompt && start && !title.startsWith(start)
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
    await this.writePending(bossId, next);
    // Read again: another addition may have come during the save.
    if (!this.pending(bossId).joined?.length) this.dropJoinNews(bossId);
  }

  private async writePending(
    sessionId: string,
    pending: ProjectBossPending | null,
  ): Promise<void> {
    const saved = this.deps.metadata
      .updateMetadata(sessionId, { projectBossPending: compact(pending) })
      .catch(logFailure(sessionId));
    const projectBoss = this.deps.metadata.getMetadata(sessionId)?.projectBoss;
    // The relation is the same, but the roster says who the boss knows of.
    if (projectBoss?.role === "boss") this.announce(sessionId, projectBoss);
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
