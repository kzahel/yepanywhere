import { randomUUID } from "node:crypto";
import {
  DEFAULT_PROJECT_BOSS_PROMPTS,
  fromUrlProjectId,
  PROJECT_BOSS_COMMAND,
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
/** What a session made boss from its menu, or by a bare `/boss`, is asked. */
const START_TEXT = "Start as this project's boss session.";
/** How many sent notes per session can still come back unread. */
const MAX_SENT_NOTES = 8;

export interface BossSessionFacts {
  projectId: UrlProjectId;
  provider?: string;
  title?: string;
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
  /** Live state in words, or undefined while the session has no process. */
  liveState(sessionId: string): string | undefined;
  deliver(
    sessionId: string,
    message: UserMessage,
  ): Promise<SessionWakeDeliveryResult>;
  /** Takes back a delivered message its provider has not read yet. */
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
  /** Notes put on messages, so one that is never sent is owed again. */
  private readonly sent = new Map<
    string,
    { note: string; pending: ProjectBossPending }[]
  >();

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
    // An archived boss still brings the project the sessions it created.
    const creators: [string, UrlProjectId][] = [];
    for (const sessionId of this.deps.metadata.getProjectBossSessionIds()) {
      const metadata = this.deps.metadata.getMetadata(sessionId);
      const relation = metadata?.projectBoss;
      if (!relation) continue;
      claimed.add(sessionId);
      if (relation.role === "boss")
        creators.push([sessionId, relation.projectId]);
      if (relation.role === "removed") removed.push(sessionId);
      if (metadata.isArchived) continue;
      if (relation.role === "boss") bosses.set(relation.projectId, sessionId);
      else if (relation.role === "member")
        members.set(sessionId, relation.projectId);
    }
    for (const [creatorId, projectId] of creators)
      for (const child of this.deps.createdSessions(creatorId))
        if (
          !claimed.has(child) &&
          !this.deps.metadata.getMetadata(child)?.isArchived
        )
          members.set(child, projectId);
    return { bosses, members, removed };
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

  private title(sessionId: string): string | undefined {
    const metadata = this.deps.metadata.getMetadata(sessionId);
    return (
      metadata?.customTitle ??
      this.facts.get(sessionId)?.title ??
      metadata?.initialPrompt?.trim().split("\n")[0]
    );
  }

  async roster(): Promise<ProjectBossRoster> {
    if (!this.enabled) return { enabled: false, bosses: [], members: [] };
    const { bosses, members, removed } = this.relations();
    await Promise.all(
      [...bosses.values(), ...members.keys()]
        .filter((id) => !this.facts.has(id))
        .map((id) => this.describe(id)),
    );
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
        }),
      ),
      removed,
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
    const tempId = `project-boss-${randomUUID()}`;
    this.starts.set(sessionId, tempId);
    // The boss prompt stays owed if this fails, and goes with whatever
    // message the session gets next.
    const result = await this.deps
      .deliver(sessionId, {
        text: START_TEXT,
        tempId,
        metadata: {
          deliveryIntent: "deferred",
          origin: "user",
          serverReceivedAt: new Date().toISOString(),
        },
      })
      .catch((error: unknown) => ({
        accepted: false as const,
        error: error instanceof Error ? error.message : String(error),
      }));
    if (!result.accepted)
      getLogger().warn(
        { sessionId, reason: result.error },
        "PROJECT_BOSS: start message was not delivered; it goes with the next one",
      );
    // Stopped while the message was on its way.
    else if (!this.isBoss(sessionId)) this.deps.cancel(sessionId, tempId);
  }

  private isBoss(sessionId: string): boolean {
    return (
      this.deps.metadata.getMetadata(sessionId)?.projectBoss?.role === "boss"
    );
  }

  /**
   * Sessions a boss created are members only through it. Records them as the
   * project's own before its part ends, for the next boss.
   */
  private keepCreated(
    bossId: string,
    projectId: UrlProjectId,
    except?: string,
  ): Promise<void>[] {
    const { members } = this.relations();
    return this.deps
      .createdSessions(bossId)
      .filter(
        (id) =>
          id !== except &&
          members.get(id) === projectId &&
          !this.deps.metadata.getMetadata(id)?.projectBoss,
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
    const { projectBossPending } =
      this.deps.metadata.getMetadata(sessionId) ?? {};
    await Promise.all([
      ...former.flatMap((id) => [
        ...this.keepCreated(id, projectId, sessionId),
        this.write(id, null, null),
      ]),
      this.write(
        sessionId,
        { role: "boss", projectId },
        { start: projectBossPending?.ended ? "again" : "first" },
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
  }

  /** Ends whichever part this session has; every session keeps running. */
  async end(sessionId: string): Promise<void> {
    this.assertEnabled();
    const { bosses, members } = this.relations();
    const { projectBoss: relation, projectBossPending: owed } =
      this.deps.metadata.getMetadata(sessionId) ?? {};
    if (relation?.role === "boss") {
      const saved = Promise.all([
        ...this.keepCreated(sessionId, relation.projectId),
        this.write(
          sessionId,
          null,
          owed?.start === "first" ? null : { ended: true },
        ),
      ]);
      const start = this.starts.get(sessionId);
      if (start) this.deps.cancel(sessionId, start);
      await saved;
      return;
    }
    const projectId = members.get(sessionId);
    if (!projectId) return;
    const boss = bosses.get(projectId);
    const createdByBoss =
      boss !== undefined && this.deps.createdSessions(boss).includes(sessionId);
    await Promise.all([
      this.write(
        sessionId,
        createdByBoss ? { role: "removed", projectId } : null,
      ),
      this.tell(boss, "left", "joined", sessionId),
    ]);
  }

  /** The boss lost its instructions; send them again with its next message. */
  compacted(sessionId: string): void {
    if (!this.isBoss(sessionId)) return;
    const owed = this.deps.metadata.getMetadata(sessionId)?.projectBossPending;
    if (!owed?.start) void this.writePending(sessionId, { start: "again" });
  }

  /** Owes the note again when the message that carried it is never sent. */
  inputDropped(sessionId: string, text: string): void {
    const notes = this.sent.get(sessionId) ?? [];
    for (const dropped of notes.filter(({ note }) => text.includes(note))) {
      notes.splice(notes.indexOf(dropped), 1);
      const owed =
        this.deps.metadata.getMetadata(sessionId)?.projectBossPending ?? {};
      void this.writePending(
        sessionId,
        this.combine(sessionId, dropped.pending, owed),
      );
    }
  }

  /** What is owed when `earlier` was never heard and `later` came after. */
  private combine(
    sessionId: string,
    earlier: ProjectBossPending,
    later: ProjectBossPending,
  ): ProjectBossPending | null {
    if (this.isBoss(sessionId)) {
      if (earlier.start) return { start: earlier.start };
      if (later.start) return { start: earlier.ended ? "again" : later.start };
    } else if (earlier.start) {
      // Never told it was boss, so there is nothing to take back.
      return earlier.start === "first" ? null : { ended: true };
    }
    const without = (list: string[] = [], other: string[] = []) =>
      list.filter((id) => !other.includes(id));
    return {
      ended: earlier.ended ?? later.ended,
      joined: [
        ...without(earlier.joined, later.left),
        ...without(later.joined, earlier.left),
      ],
      left: [
        ...without(earlier.left, later.joined),
        ...without(later.left, earlier.joined),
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
    message: UserMessage,
    commands: readonly SlashCommand[] | null | undefined,
  ): UserMessage {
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
    const pending =
      this.deps.metadata.getMetadata(sessionId)?.projectBossPending;
    const note = pending && this.compose(sessionId, projectId, pending);
    if (!note) return text === message.text ? message : { ...message, text };
    void this.writePending(sessionId, null);
    this.sent.set(sessionId, [
      ...(this.sent.get(sessionId) ?? []).slice(1 - MAX_SENT_NOTES),
      { note: wrapProjectBossNote(note, ""), pending },
    ]);
    return { ...message, text: wrapProjectBossNote(note, text) };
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
    return command.argument.trim() || START_TEXT;
  }

  private compose(
    sessionId: string,
    projectId: UrlProjectId,
    pending: ProjectBossPending,
  ): string {
    const relation = this.deps.metadata.getMetadata(sessionId)?.projectBoss;
    const project = relation?.projectId ?? projectId;
    if (pending.start) {
      const { members } = this.relations();
      return this.prompt(
        "start",
        project,
        [...members].filter(([, id]) => id === project).map(([id]) => id),
      );
    }
    return [
      pending.ended && this.prompt("ended", project),
      pending.joined?.length && this.prompt("joined", project, pending.joined),
      pending.left?.length && this.prompt("left", project, pending.left),
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  private prompt(
    key: ProjectBossPromptKey,
    projectId: UrlProjectId,
    sessionIds?: readonly string[],
  ): string {
    const template =
      this.deps.settings()?.prompts?.[key] ?? DEFAULT_PROJECT_BOSS_PROMPTS[key];
    const sessions = sessionIds ? this.list(sessionIds) : "";
    const project = `${this.deps.projectName(projectId)} (${fromUrlProjectId(projectId)})`;
    // An edited prompt without the placeholder still carries the sessions.
    const body =
      sessions && !template.includes("{{sessions}}")
        ? `${template}\n\n{{sessions}}`
        : template;
    return body
      .replaceAll("{{project}}", () => project)
      .replaceAll("{{sessions}}", () => sessions);
  }

  private list(sessionIds: readonly string[]): string {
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
      return `- ${title} (${facts.filter(Boolean).join(", ")})`;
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
    const pending =
      this.deps.metadata.getMetadata(bossId)?.projectBossPending ?? {};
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
  }

  private async writePending(
    sessionId: string,
    pending: ProjectBossPending | null,
  ): Promise<void> {
    const kept = Object.entries(pending ?? {}).filter(([, value]) =>
      Array.isArray(value) ? value.length : value,
    );
    await this.deps.metadata
      .updateMetadata(sessionId, {
        projectBossPending: kept.length ? Object.fromEntries(kept) : null,
      })
      .catch(logFailure(sessionId));
  }

  private async write(
    sessionId: string,
    projectBoss: ProjectBossMembership | null,
    projectBossPending?: ProjectBossPending | null,
  ): Promise<void> {
    const saved = this.deps.metadata.updateMetadata(sessionId, {
      projectBoss,
      projectBossPending,
    });
    this.deps.eventBus?.emit({
      type: "session-metadata-changed",
      sessionId,
      projectBoss,
      timestamp: new Date().toISOString(),
    });
    await saved;
  }
}

const logFailure = (sessionId: string) => (error: unknown) => {
  getLogger().error(
    { err: error, sessionId },
    "PROJECT_BOSS: could not save the change",
  );
};
