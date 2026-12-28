/**
 * In-memory server for the static interactive demo (plan 202 step 6).
 *
 * Answers the client's ordinary API paths from a fixture captured from the
 * real server (scripts/demo-fixtures.ts) and plays scripted turns as the same
 * session/activity stream events a YA server emits. All state lives in this
 * object; nothing is sent over the network.
 */
import type {
  FleetHostSummary,
  FleetInboxItem,
  FleetInboxResponse,
  ProjectBossRoster,
  ProviderName,
  SessionRelationshipPage,
  UrlProjectId,
} from "@yep-anywhere/shared";
import type { StreamHandlers, Subscription } from "../lib/transport/types";
import { generateUUID } from "../lib/uuid";
import { DemoHttpError } from "./demoHttpError";
import { type DemoGitFixture, DemoSourceControl } from "./demoSourceControl";

type Json = Record<string, unknown>;

interface ScriptFixture {
  messages: Json[];
  /** Identifiers a replay must make unique (message uuids and tool ids). */
  ids: string[];
}

export interface DemoFleetFixture {
  hosts: Json[];
  peerItems: Json[];
}

export interface DemoFixture {
  generatedAt: number;
  projectIds: Record<string, string>;
  sessions: Record<string, { id: string; repo: string; provider: string }>;
  running: string[];
  statics: Record<string, unknown>;
  projects: Json;
  projectDetails: Record<string, { project: Json; app: Json }>;
  sessionList: Json;
  inboxItems: Json[];
  sessionDetails: Record<string, { detail: Json; metadata: Json }>;
  pending: Record<string, Json>;
  scripts: Record<string, ScriptFixture>;
  git: Record<string, DemoGitFixture>;
  projectBosses?: Json;
  fleet?: DemoFleetFixture;
}

type ProcessState = "idle" | "in-turn" | "waiting-input";

interface DemoSession {
  id: string;
  key: string | null;
  projectId: string;
  repo: string;
  provider: string;
  model: string | undefined;
  summary: Json;
  inboxItem: Json;
  detail: Json;
  metadata: Json;
  messages: Json[];
  state: ProcessState;
  pending: Json | null;
  /** Script to play once the session is first watched. */
  onOpenScript: string | null;
  /** Prompts sent while a call waits for approval; delivered after it. */
  held: Json[];
  queue: string[];
  playing: boolean;
  eventSeq: number;
  permissionMode: string;
  modeVersion: number;
}

/** Real-timer default; tests can pass a controllable scheduler. */
interface DemoScheduler {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realScheduler: DemoScheduler = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const HEARTBEAT_MS = 30_000;
const UNHANDLED_MARK = "ya-demo-unhandled";
const STREAM_CHUNK_MS = 28;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** Epoch-millisecond fields the captured file metadata carries. */
const EPOCH_MS_KEYS = new Set(["modifiedAt", "mtimeMs", "asOf"]);

const EMPTY_BOSS_ROSTER: ProjectBossRoster = {
  enabled: false,
  bosses: [],
  members: [],
  asOf: 0,
};

const TEXT_ENCODER = new TextEncoder();

/** Shift every timestamp so the fixture reads as recent activity. */
function rebase<T>(value: T, offsetMs: number): T {
  return JSON.parse(JSON.stringify(value), (key, entry: unknown) =>
    typeof entry === "string" && ISO_TIME.test(entry)
      ? new Date(Date.parse(entry) + offsetMs).toISOString()
      : typeof entry === "number" && EPOCH_MS_KEYS.has(key)
        ? entry + offsetMs
        : entry,
  ) as T;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function textOf(message: Json): string | null {
  const content = (message.message as Json | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const text = (content as Json[])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
  return text || null;
}

/** Plain-text preview, as the server's hover-card excerpt reads. */
function excerpt(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/[*`>#|]/g, "")
    .replace(/\n{2,}/g, "\n")
    .trim()
    .slice(0, 280);
}

function streamChunks(text: string): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length) {
    const target = 6 + (chunks.length % 5) * 2;
    const space = rest.indexOf(" ", target);
    const end = space === -1 || space > target + 10 ? target : space + 1;
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return chunks;
}

export class DemoWorkspace {
  private readonly fixture: DemoFixture;
  private readonly scheduler: DemoScheduler;
  private statics: Record<string, unknown> = {};
  private sessions = new Map<string, DemoSession>();
  private sessionOrder: string[] = [];
  private bossRoster: ProjectBossRoster = clone(EMPTY_BOSS_ROSTER);
  private fleetHosts: FleetHostSummary[] = [];
  private fleetPeerItems: FleetInboxItem[] = [];
  private fleetRevision = 1;
  private fleetStreams = new Set<{
    push: (event: string, data: unknown) => void;
    close: () => void;
  }>();
  private sourceControl!: DemoSourceControl;
  private creations = new Map<string, Json>();
  private activity = new Set<StreamHandlers>();
  private sessionSubscribers = new Map<string, Set<StreamHandlers>>();
  private passiveSubscriptions = new Set<StreamHandlers>();
  private timers = new Set<unknown>();
  private heartbeat: unknown = null;
  private replay = 0;
  private activitySeq = 0;
  private disposed = false;

  constructor(fixture: DemoFixture, scheduler: DemoScheduler = realScheduler) {
    this.fixture = fixture;
    this.scheduler = scheduler;
    this.load();
  }

  dispose(): void {
    this.disposed = true;
    for (const handle of this.timers) this.scheduler.clearTimeout(handle);
    this.timers.clear();
    this.stopHeartbeat();
    this.activity.clear();
    this.sessionSubscribers.clear();
    this.passiveSubscriptions.clear();
    for (const stream of [...this.fleetStreams]) stream.close();
    this.fleetStreams.clear();
  }

  // ---------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------

  private load(): void {
    const fixture = rebase(this.fixture, Date.now() - this.fixture.generatedAt);
    this.statics = fixture.statics;
    this.bossRoster = fixture.projectBosses
      ? (clone(fixture.projectBosses) as unknown as ProjectBossRoster)
      : clone(EMPTY_BOSS_ROSTER);
    this.fleetHosts = fixture.fleet
      ? (clone(fixture.fleet.hosts) as unknown as FleetHostSummary[])
      : [];
    this.fleetPeerItems = fixture.fleet
      ? (clone(fixture.fleet.peerItems) as unknown as FleetInboxItem[])
      : [];
    this.fleetRevision = 1;
    this.sessions.clear();
    this.creations.clear();
    const keys = new Map(
      Object.entries(fixture.sessions).map(([key, value]) => [value.id, key]),
    );
    const summaries = (fixture.sessionList.sessions as Json[]) ?? [];
    const inboxItems = new Map(
      fixture.inboxItems.map((item) => [item.sessionId as string, item]),
    );
    this.sessionOrder = summaries.map((summary) => summary.id as string);
    for (const summary of summaries) {
      const id = summary.id as string;
      const key = keys.get(id) ?? null;
      const stored = fixture.sessionDetails[id];
      if (!stored) continue;
      const detailSession = stored.detail.session as Json;
      const pending = fixture.pending[id] ?? null;
      const running = fixture.running.includes(id);
      const { tier: _tier, ...inboxItem } = inboxItems.get(id) ?? {
        sessionId: id,
        projectId: summary.projectId,
        projectName: summary.projectName,
        sessionTitle: summary.customTitle ?? summary.title,
        updatedAt: summary.updatedAt,
      };
      this.sessions.set(id, {
        id,
        key,
        projectId: summary.projectId as string,
        repo: summary.projectName as string,
        provider: summary.provider as string,
        model:
          (detailSession.model as string | undefined) ??
          (summary.model as string | undefined),
        summary,
        inboxItem,
        detail: stored.detail,
        metadata: stored.metadata,
        messages: (stored.detail.messages as Json[]) ?? [],
        state: pending ? "waiting-input" : running ? "in-turn" : "idle",
        pending,
        onOpenScript: running && key ? `continue:${key}` : null,
        held: [],
        queue: [],
        playing: false,
        eventSeq: 0,
        permissionMode: "default",
        modeVersion: 1,
      });
    }
    const projectPaths = new Map(
      ((fixture.projects.projects as Json[]) ?? []).map((project) => [
        String(project.id),
        String(project.path),
      ]),
    );
    this.sourceControl = new DemoSourceControl(
      fixture.git,
      projectPaths,
      (projectId, target, prompt, newSession) =>
        this.deliverReview(projectId, target, prompt, newSession),
    );
  }

  private ownership(session: DemoSession): Json {
    return { owner: "self", processId: `demo-${session.id}` };
  }

  private liveFields(session: DemoSession): Json {
    return {
      ownership: this.ownership(session),
      ...(session.state === "idle" ? {} : { activity: session.state }),
      ...(session.pending ? { pendingInputType: "tool-approval" } : {}),
    };
  }

  private summaryOf(session: DemoSession): Json {
    return {
      ...session.summary,
      ...this.liveFields(session),
      modelConfig: {
        provider: session.provider,
        ...(session.model ? { model: session.model } : {}),
      },
    };
  }

  private bossSessionFor(sessionId: string): string | undefined {
    const member = this.bossRoster.members.find(
      (entry) => entry.sessionId === sessionId,
    );
    if (!member) return undefined;
    return this.bossRoster.bosses.find(
      (boss) => boss.projectId === member.projectId,
    )?.sessionId;
  }

  private localFleetHostId(): string {
    return (
      this.fleetHosts.find((host) => host.local)?.serverId ?? "demo-local-host"
    );
  }

  private inboxItemOf(session: DemoSession): Json {
    const bossId = this.bossSessionFor(session.id);
    const labels = Array.isArray(session.summary.labels)
      ? session.summary.labels
      : undefined;
    return {
      ...session.inboxItem,
      ...this.liveFields(session),
      updatedAt: session.summary.updatedAt,
      hasUnread: session.summary.hasUnread,
      ...(labels ? { labels } : {}),
      ...(bossId ? { createdBySessionId: bossId } : {}),
      modelConfig: {
        provider: session.provider,
        ...(session.model ? { model: session.model } : {}),
      },
    };
  }

  private orderedSessions(): DemoSession[] {
    return this.sessionOrder
      .map((id) => this.sessions.get(id))
      .filter((session): session is DemoSession => session !== undefined)
      .sort((a, b) =>
        String(b.summary.updatedAt).localeCompare(String(a.summary.updatedAt)),
      );
  }

  private require(sessionId: string): DemoSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new DemoHttpError(404, "Session not found");
    return session;
  }

  // ---------------------------------------------------------------------
  // Requests
  // ---------------------------------------------------------------------

  async request(path: string, init?: RequestInit): Promise<unknown> {
    if (this.disposed) throw new DemoHttpError(503, "Demo stopped");
    const method = (init?.method ?? "GET").toUpperCase();
    const url = new URL(path, "https://demo.invalid");
    const pathname = url.pathname.replace(/^\/api(?=\/)/, "");
    const query = url.searchParams;
    let body: Json = {};
    if (typeof init?.body === "string" && init.body) {
      try {
        body = JSON.parse(init.body) as Json;
      } catch {
        body = {};
      }
    }
    const result =
      method === "GET"
        ? this.read(pathname, query)
        : this.write(method, pathname, body);
    if (result === undefined) {
      // A route the fixture cannot answer; the browser check asserts none.
      performance.mark(UNHANDLED_MARK, { detail: `${method} ${pathname}` });
      if (import.meta.env.DEV)
        console.debug("[demo] unhandled request", method, pathname);
      throw new DemoHttpError(404, "Not available in the demo");
    }
    return clone(result);
  }

  /** Raw project file bytes; the demo has no other binary content. */
  async blob(path: string): Promise<Blob> {
    const blob = this.sourceControl.blob(path);
    if (!blob) throw new DemoHttpError(404, "File not found");
    return blob;
  }

  /** Server-sent event streams backed by in-memory state (Fleet Inbox). */
  streamResponse(path: string, init?: RequestInit): Response | null {
    if (this.disposed) return null;
    const url = new URL(path, "https://demo.invalid");
    const pathname = url.pathname.replace(/^\/api(?=\/)/, "");
    if (pathname !== "/fleet/events") return null;
    if (!this.fleetHosts.length) return null;
    const signal = init?.signal;
    let entry:
      | { push: (event: string, data: unknown) => void; close: () => void }
      | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          if (entry) this.fleetStreams.delete(entry);
          try {
            controller.close();
          } catch {
            // Stream already closed by reader cancellation.
          }
        };
        const push = (event: string, data: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(
              TEXT_ENCODER.encode(
                `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
              ),
            );
          } catch {
            close();
          }
        };
        entry = { push, close };
        this.fleetStreams.add(entry);
        if (signal?.aborted) {
          close();
          return;
        }
        signal?.addEventListener("abort", close, { once: true });
        push("fleet-snapshot", {
          type: "fleet-snapshot",
          snapshot: this.buildFleetSnapshot(),
        });
      },
      cancel: () => {
        entry?.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      },
    });
  }

  private read(pathname: string, query: URLSearchParams): unknown {
    const segments = pathname
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent);
    if (pathname === "/inbox") return this.inbox();
    if (pathname === "/sessions") return this.sessionList(query);
    if (pathname === "/projects") return this.fixture.projects;
    if (pathname === "/processes") return this.processList();
    if (pathname === "/project-bosses") return this.projectBossRoster();
    if (pathname === "/fleet/inbox")
      return this.fleetHosts.length ? this.buildFleetSnapshot() : undefined;
    if (
      segments[0] === "fleet" &&
      segments[1] === "servers" &&
      segments[2] &&
      segments[3] === "sessions" &&
      segments[4] &&
      segments[5] === "requests" &&
      segments.length === 6
    )
      return this.fleetSessionRequests(segments[2], segments[4]);
    if (
      segments[0] === "providers" &&
      segments[1] &&
      segments[2] === "subscription-usage" &&
      segments.length === 3
    )
      return this.statics[pathname] ?? { usage: null };
    if (pathname === "/agent-auth-router/connections")
      return { defaultRouterId: null, routers: [] };
    if (pathname === "/agent-auth-router/connections/recovery")
      return {
        defaultRouterId: null,
        defaultPairingName: "Yep Anywhere on alex-dev-mbp",
        routers: [],
      };
    if (pathname === "/drafts/index")
      return { entries: [], next: null, owner: "", sequence: 0 };
    if (pathname === "/drafts/changes") return { sequence: 0 };
    if (pathname === "/onboarding") return { complete: true };
    if (pathname === "/recents") return { recents: [] };
    // No other browser has connected to the demo's fictional server.
    if (pathname === "/browser-profiles") return { profiles: [] };
    if (segments[0] === "sessions" && segments[2] === "process" && segments[1])
      return this.processInfo(segments[1]);
    if (segments[0] === "session-creations" && segments[1])
      return this.creations.get(segments[1]);
    if (segments[0] === "projects" && segments[1]) {
      const projectId = segments[1];
      const rest = segments.slice(2);
      const project = this.fixture.projectDetails[projectId];
      if (!rest.length) return project?.project;
      if (rest[0] === "app" && rest.length === 1) return project?.app;
      if (rest[0] === "sessions" && rest[1]) {
        if (rest.length === 2) return this.sessionDetail(rest[1], query);
        if (rest[2] === "metadata") return this.sessionMetadata(rest[1]);
        if (rest[2] === "relationships" && rest.length === 3)
          return this.sessionRelationships(projectId, rest[1]);
        return undefined;
      }
      const sourceControl = this.sourceControl.read(projectId, rest, query);
      if (sourceControl !== undefined) return sourceControl;
      if (rest[0] === "queue")
        return { items: [], dispatchState: { status: "running" } };
      return undefined;
    }
    return this.statics[pathname];
  }

  private write(method: string, pathname: string, body: Json): unknown {
    const segments = pathname
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent);
    if (segments[0] === "sessions" && segments[1]) {
      const sessionId = segments[1];
      switch (segments[2]) {
        case "input":
          return this.respondToInput(sessionId, body);
        case "messages":
          return this.queueMessage(sessionId, body);
        case "mark-seen":
          return this.markSeen(sessionId);
        case "metadata":
          return this.updateMetadata(sessionId, body);
        case "mode":
          return this.setMode(sessionId, body);
        case "project-boss":
          return this.updateProjectBoss(method, sessionId, body);
        case "view":
          return { ok: true };
        default:
          return undefined;
      }
    }
    if (pathname === "/fleet/refresh" && method === "POST") {
      this.emitFleetUpdated();
      return { ok: true };
    }
    if (
      method === "POST" &&
      segments[0] === "fleet" &&
      segments[1] === "servers" &&
      segments[2] &&
      segments[3] === "sessions" &&
      segments[4] &&
      segments[5] === "requests" &&
      segments[6] &&
      segments[7] === "response" &&
      segments.length === 8
    ) {
      return this.respondToFleetRequest(
        segments[2],
        segments[4],
        segments[6],
        body,
      );
    }
    if (segments[0] === "projects" && segments[1]) {
      const projectId = segments[1];
      const rest = segments.slice(2);
      if (rest[0] === "session-creations")
        return this.createSession(projectId, body);
      if (rest[0] === "sessions" && rest[2] === "refresh-preview") {
        const session = this.sessions.get(rest[1] ?? "");
        return { lastAgentText: session?.summary.lastAgentText ?? null };
      }
      return this.sourceControl.write(method, projectId, rest, body);
    }
    if (pathname === "/session-creations" && typeof body.projectId === "string")
      return this.createSession(body.projectId, body);
    if (pathname === "/recents/visit") return { recorded: true };
    if (pathname === "/agent-auth-router/selection") return null;
    if (pathname === "/agent-auth-router/connections/selection")
      return { defaultRouterId: null, routers: [] };
    if (pathname === "/rendez/compose") return { active: false };
    // Drafts stay in the browser: the fixture's server does not advertise
    // account-owned draft sync, so the client never writes them here.
    return undefined;
  }

  private inbox(): Json {
    const tiers: Record<string, Json[]> = {
      needsAttention: [],
      active: [],
      recentActivity: [],
      unread8h: [],
      unread24h: [],
    };
    for (const session of this.orderedSessions()) {
      const tier =
        session.state === "waiting-input"
          ? "needsAttention"
          : session.state === "in-turn"
            ? "active"
            : "recentActivity";
      tiers[tier]?.push(this.inboxItemOf(session));
    }
    return {
      catalog: { complete: true, refreshing: false },
      ...tiers,
    };
  }

  private sessionList(query: URLSearchParams): Json {
    const base = this.fixture.sessionList;
    let sessions = this.orderedSessions().map((session) =>
      this.summaryOf(session),
    );
    if (query.get("starred") === "true")
      sessions = sessions.filter((session) => session.isStarred === true);
    if (query.get("categorized") === "true")
      sessions = sessions.filter(
        (session) => typeof session.sidebarCategory === "string",
      );
    const projectId = query.get("project") ?? query.get("projectId");
    if (projectId)
      sessions = sessions.filter((session) => session.projectId === projectId);
    const all = this.orderedSessions();
    return {
      ...base,
      sessions,
      hasMore: false,
      stats: {
        ...(base.stats as Json),
        totalCount: all.length,
        unreadCount: all.filter((session) => session.summary.hasUnread).length,
      },
    };
  }

  private sessionDetail(sessionId: string, query: URLSearchParams): Json {
    const session = this.require(sessionId);
    const after = query.get("afterMessageId");
    let messages = session.messages;
    if (after) {
      const index = messages.findIndex((message) => message.uuid === after);
      messages = index === -1 ? messages : messages.slice(index + 1);
    }
    const {
      pagination: _pagination,
      messages: _messages,
      ...envelope
    } = session.detail;
    return {
      ...envelope,
      session: {
        ...(session.detail.session as Json),
        ...this.summaryOf(session),
        id: session.id,
        messageCount: session.messages.length,
      },
      messages,
      ownership: this.ownership(session),
      processState: session.state,
      pendingInputRequest: session.pending,
      // Incremental reads carry no pagination; with it, the client would treat
      // the newer rows as a replacement tail, as the server never sends them.
      ...(after
        ? {}
        : {
            pagination: {
              hasOlderMessages: false,
              totalMessageCount: session.messages.length,
              returnedMessageCount: messages.length,
              totalCompactions: 0,
            },
          }),
    };
  }

  private sessionMetadata(sessionId: string): Json {
    const session = this.require(sessionId);
    return {
      ...session.metadata,
      session: {
        ...(session.metadata.session as Json),
        ...this.summaryOf(session),
        id: session.id,
        messageCount: session.messages.length,
      },
      ownership: this.ownership(session),
      processState: session.state,
      pendingInputRequest: session.pending,
    };
  }

  /** Boss-to-worker creation links for sessions on the boss roster. */
  private sessionRelationships(
    projectId: string,
    sessionId: string,
  ): SessionRelationshipPage {
    const session = this.require(sessionId);
    if (session.projectId !== projectId)
      throw new DemoHttpError(404, "Session not found");
    const serverId = this.localFleetHostId();
    const endpoint = (target: DemoSession) => ({
      kind: "session" as const,
      serverId,
      sessionId: target.id,
      projectId: target.projectId,
      provider: target.provider as ProviderName,
    });
    const relationships: SessionRelationshipPage["relationships"] = [];
    const boss = this.bossRoster.bosses.find((b) => b.sessionId === sessionId);
    if (boss) {
      for (const member of this.bossRoster.members) {
        if (member.projectId !== boss.projectId) continue;
        const worker = this.sessions.get(member.sessionId);
        if (!worker) continue;
        relationships.push({
          type: "launched",
          source: endpoint(session),
          target: endpoint(worker),
          evidence: [
            {
              trust: "local-authenticated",
              observedAt: String(
                worker.summary.createdAt ?? worker.summary.updatedAt,
              ),
              title: String(
                worker.summary.customTitle ?? worker.summary.title ?? "",
              ),
            },
          ],
        });
      }
    } else {
      const bossId = this.bossSessionFor(sessionId);
      const bossSession = bossId ? this.sessions.get(bossId) : undefined;
      if (bossSession) {
        relationships.push({
          type: "launched",
          source: endpoint(bossSession),
          target: endpoint(session),
          evidence: [
            {
              trust: "local-authenticated",
              observedAt: String(
                session.summary.createdAt ?? session.summary.updatedAt,
              ),
              title: String(
                session.summary.customTitle ?? session.summary.title ?? "",
              ),
            },
          ],
        });
      }
    }
    return { relationships, nextCursor: null };
  }

  private processList(): Json {
    const processes = this.orderedSessions()
      .filter((session) => session.state !== "idle")
      .map((session) => ({
        id: `demo-${session.id}`,
        sessionId: session.id,
        projectId: session.projectId,
        projectPath: `/Users/alex-dev/code/${session.repo}`,
        projectName: session.repo,
        sessionTitle: (session.summary.customTitle ??
          session.summary.title ??
          null) as string | null,
        state: session.state,
        startedAt: String(
          session.summary.createdAt ?? new Date().toISOString(),
        ),
        queueDepth: 0,
        provider: session.provider,
        ...(session.model ? { model: session.model } : {}),
      }));
    return { processes, terminatedProcesses: [] };
  }

  private projectBossRoster(): ProjectBossRoster {
    return { ...this.bossRoster, asOf: Date.now() };
  }

  private updateProjectBoss(
    method: string,
    sessionId: string,
    body: Json,
  ): ProjectBossRoster {
    const session = this.require(sessionId);
    const title = String(
      session.summary.customTitle ?? session.summary.title ?? "",
    );
    if (method === "DELETE") {
      const removedBoss = this.bossRoster.bosses.find(
        (b) => b.sessionId === sessionId,
      );
      this.bossRoster = {
        ...this.bossRoster,
        bosses: this.bossRoster.bosses.filter((b) => b.sessionId !== sessionId),
        members: this.bossRoster.members.filter(
          (m) =>
            m.sessionId !== sessionId &&
            (!removedBoss || m.projectId !== removedBoss.projectId),
        ),
        asOf: Date.now(),
      };
    } else if (method === "PUT" && body.role === "boss") {
      const projectId = session.projectId as UrlProjectId;
      this.bossRoster = {
        ...this.bossRoster,
        enabled: true,
        bosses: [
          ...this.bossRoster.bosses.filter((b) => b.projectId !== projectId),
          { projectId, sessionId, title },
        ],
        members: this.bossRoster.members.filter(
          (m) => m.sessionId !== sessionId,
        ),
        asOf: Date.now(),
      };
    } else if (
      method === "PUT" &&
      body.role === "member" &&
      typeof body.projectId === "string"
    ) {
      const bossProjectId = body.projectId as UrlProjectId;
      this.bossRoster = {
        ...this.bossRoster,
        enabled: true,
        members: [
          ...this.bossRoster.members.filter((m) => m.sessionId !== sessionId),
          {
            projectId: bossProjectId,
            sessionProjectId: session.projectId as UrlProjectId,
            sessionId,
            title,
          },
        ],
        asOf: Date.now(),
      };
    }
    this.emitActivity("session-metadata-changed", {
      type: "session-metadata-changed",
      sessionId,
      projectBoss:
        method === "DELETE"
          ? null
          : { role: body.role, projectId: body.projectId ?? session.projectId },
      timestamp: new Date().toISOString(),
    });
    this.emitFleetUpdated();
    return this.projectBossRoster();
  }

  private buildFleetSnapshot(): FleetInboxResponse {
    const nowIso = new Date().toISOString();
    const localId = this.localFleetHostId();
    const localItems: FleetInboxItem[] = this.orderedSessions().map(
      (session) => {
        const bossId = this.bossSessionFor(session.id);
        const labels = Array.isArray(session.summary.labels)
          ? (session.summary.labels as string[])
          : undefined;
        return {
          serverId: localId,
          sessionId: session.id,
          projectId: session.projectId,
          projectName: session.repo,
          sessionTitle: String(
            session.summary.customTitle ?? session.summary.title ?? "",
          ),
          customTitle:
            typeof session.summary.customTitle === "string"
              ? session.summary.customTitle
              : undefined,
          updatedAt: String(session.summary.updatedAt),
          hasUnread: Boolean(session.summary.hasUnread),
          ...(labels?.length ? { labels } : {}),
          ...(session.state === "idle" ? {} : { activity: session.state }),
          ...(session.pending
            ? {
                pendingInputType: "tool-approval" as const,
                pendingRequestId: String(session.pending.id),
              }
            : {}),
          ...(bossId
            ? {
                createdBy: {
                  serverId: localId,
                  sessionId: bossId,
                  trust: "local-authenticated" as const,
                },
              }
            : {}),
          modelConfig: {
            provider: session.provider as ProviderName,
            ...(session.model ? { model: session.model } : {}),
          },
        };
      },
    );
    const allItems = [...localItems, ...this.fleetPeerItems].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    const needsAttention: FleetInboxItem[] = [];
    const active: FleetInboxItem[] = [];
    const recentActivity: FleetInboxItem[] = [];
    for (const item of allItems) {
      if (item.pendingInputType || item.activity === "waiting-input")
        needsAttention.push(item);
      else if (item.activity === "in-turn") active.push(item);
      else recentActivity.push(item);
    }
    const localActiveCount = localItems.filter(
      (item) => item.activity === "in-turn" || item.pendingInputType,
    ).length;
    const hosts: FleetHostSummary[] = this.fleetHosts.map((host) =>
      host.local
        ? {
            ...host,
            lastSyncedAt: nowIso,
            health: host.health
              ? { ...host.health, activeSessions: localActiveCount }
              : undefined,
          }
        : { ...host, lastSyncedAt: nowIso },
    );
    return {
      revision: this.fleetRevision,
      observedAt: nowIso,
      hosts,
      needsAttention,
      active,
      recentActivity,
      unread8h: [],
      unread24h: [],
    };
  }

  private emitFleetUpdated(): void {
    if (!this.fleetHosts.length) return;
    this.fleetRevision += 1;
    const payload = { type: "fleet-updated", revision: this.fleetRevision };
    for (const stream of [...this.fleetStreams])
      stream.push("fleet-updated", payload);
  }

  private fleetSessionRequests(serverId: string, sessionId: string): Json {
    if (serverId === this.localFleetHostId()) {
      const session = this.sessions.get(sessionId);
      if (!session?.pending) return { items: [] };
      return {
        items: [
          {
            id: String(session.pending.id),
            kind: "permission",
            description: String(session.pending.prompt ?? "Allow tool?"),
            toolName:
              typeof session.pending.toolName === "string"
                ? session.pending.toolName
                : undefined,
            canRespond: true,
          },
        ],
      };
    }
    const peer = this.fleetPeerItems.find(
      (item) => item.serverId === serverId && item.sessionId === sessionId,
    );
    if (!peer?.pendingRequestId) return { items: [] };
    return {
      items: [
        {
          id: peer.pendingRequestId,
          kind: "permission",
          description: "Allow tool execution?",
          toolName: "Bash",
          canRespond: true,
        },
      ],
    };
  }

  private respondToFleetRequest(
    serverId: string,
    sessionId: string,
    requestId: string,
    body: Json,
  ): Json {
    const decision = body.response === "deny" ? "deny" : "approve";
    if (serverId === this.localFleetHostId()) {
      return this.respondToInput(sessionId, {
        requestId,
        response: decision,
      });
    }
    const peer = this.fleetPeerItems.find(
      (item) => item.serverId === serverId && item.sessionId === sessionId,
    );
    if (!peer || peer.pendingRequestId !== requestId)
      return { accepted: false };
    delete peer.pendingInputType;
    delete peer.pendingRequestId;
    peer.updatedAt = new Date().toISOString();
    if (decision === "approve") {
      peer.activity = "in-turn";
      this.emitFleetUpdated();
      this.later(() => {
        delete peer.activity;
        peer.hasUnread = true;
        peer.updatedAt = new Date().toISOString();
        this.emitFleetUpdated();
      }, 2_800);
    } else {
      delete peer.activity;
      peer.hasUnread = true;
      this.emitFleetUpdated();
    }
    return { accepted: true };
  }

  private processInfo(sessionId: string): Json {
    const session = this.require(sessionId);
    return {
      process: {
        id: `demo-${session.id}`,
        sessionId: session.id,
        projectId: session.projectId,
        projectPath: `/Users/alex-dev/code/${session.repo}`,
        projectName: session.repo,
        sessionTitle: (session.summary.customTitle ??
          session.summary.title ??
          null) as string | null,
        state: session.state,
        startedAt: String(
          session.summary.createdAt ?? new Date().toISOString(),
        ),
        queueDepth: 0,
        provider: session.provider,
        ...(session.model ? { model: session.model } : {}),
      },
    };
  }

  private markSeen(sessionId: string): Json {
    const session = this.require(sessionId);
    session.summary.hasUnread = false;
    this.emitActivity("session-seen", {
      type: "session-seen",
      sessionId,
      timestamp: new Date().toISOString(),
    });
    return { marked: true };
  }

  private updateMetadata(sessionId: string, body: Json): Json {
    const session = this.require(sessionId);
    if (typeof body.title === "string")
      session.summary.customTitle = body.title;
    if (typeof body.starred === "boolean")
      session.summary.isStarred = body.starred;
    if (typeof body.archived === "boolean")
      session.summary.isArchived = body.archived;
    this.emitActivity("session-metadata-changed", {
      type: "session-metadata-changed",
      sessionId,
      ...(typeof body.title === "string" ? { title: body.title } : {}),
      ...(typeof body.starred === "boolean" ? { starred: body.starred } : {}),
      ...(typeof body.archived === "boolean"
        ? { archived: body.archived }
        : {}),
      timestamp: new Date().toISOString(),
    });
    return { updated: true };
  }

  private setMode(sessionId: string, body: Json): Json {
    const session = this.require(sessionId);
    if (typeof body.mode === "string") session.permissionMode = body.mode;
    session.modeVersion += 1;
    this.emitSession(session, "mode-change", {
      permissionMode: session.permissionMode,
      modeVersion: session.modeVersion,
    });
    return {
      permissionMode: session.permissionMode,
      appliedPermissionMode: session.permissionMode,
      modeVersion: session.modeVersion,
    };
  }

  private respondToInput(sessionId: string, body: Json): Json {
    const session = this.require(sessionId);
    const pending = session.pending;
    if (!pending || pending.id !== body.requestId)
      return { accepted: false, pendingInputRequest: pending };
    const approved = body.response !== "deny";
    session.pending = null;
    this.clearOrphanMarker(session, String(pending.id));
    this.setState(session, "in-turn");
    const script = `${approved ? "approve" : "deny"}:${session.key}`;
    session.queue.push(script);
    this.later(() => this.pump(session), 350);
    return { accepted: true, pendingInputRequest: null };
  }

  /**
   * A call waiting for approval is reported as orphaned (no result yet). Once
   * it is answered the server stops reporting that, and live viewers receive
   * the corrected row.
   */
  private clearOrphanMarker(session: DemoSession, toolUseId: string): void {
    session.messages = session.messages.map((message) => {
      const orphans = message.orphanedToolUseIds;
      if (!Array.isArray(orphans) || !orphans.includes(toolUseId))
        return message;
      // Explicitly empty: viewers merge a re-sent row over the one they hold.
      const row = {
        ...message,
        orphanedToolUseIds: orphans.filter((id) => id !== toolUseId),
      };
      return row;
    });
  }

  private queueMessage(sessionId: string, body: Json): Json {
    const session = this.require(sessionId);
    const text = String(body.message ?? "");
    const tempId = typeof body.tempId === "string" ? body.tempId : undefined;
    const user: Json = {
      type: "user",
      uuid: generateUUID(),
      message: { role: "user", content: text },
      ...(tempId ? { tempId } : {}),
    };
    // Echo after the HTTP reply, as the server's stream does. A call that
    // is waiting for approval keeps waiting; the prompt follows its answer.
    this.later(() => {
      if (session.pending) {
        session.held.push(user);
        return;
      }
      this.deliverPrompt(session, user);
    }, 60);
    return {
      queued: true,
      processId: `demo-${session.id}`,
      serverTimestamp: Date.now(),
    };
  }

  /** Appends a user turn and plays the project's scripted reply. */
  private deliverPrompt(session: DemoSession, user: Json): void {
    this.append(session, user);
    session.summary.lastHumanTurnAt = new Date().toISOString();
    if (session.state !== "in-turn") this.setState(session, "in-turn");
    session.queue.push(`reply:${session.repo}`);
    this.pump(session);
  }

  /** A submitted Source Control review reaches its target as a prompt. */
  private deliverReview(
    projectId: string,
    target: string,
    prompt: string,
    newSession: Json | undefined,
  ): string {
    const existing = target === "new" ? undefined : this.sessions.get(target);
    if (existing) {
      const user: Json = {
        type: "user",
        uuid: generateUUID(),
        message: { role: "user", content: prompt },
      };
      if (existing.pending) existing.held.push(user);
      else this.later(() => this.deliverPrompt(existing, user), 60);
      return existing.id;
    }
    return this.startSession(projectId, prompt, newSession ?? {}).id;
  }

  private createSession(projectId: string, body: Json): Json {
    const requestId =
      typeof body.requestId === "string" ? body.requestId : generateUUID();
    const existing = this.creations.get(requestId);
    if (existing) return existing;
    const session = this.startSession(
      projectId,
      String(body.message ?? ""),
      body,
    );
    const receipt: Json = {
      requestId,
      sessionId: session.id,
      projectId,
      provider: session.provider,
      creation: {
        state: "bound",
        attemptId: generateUUID(),
        updatedAt: new Date().toISOString(),
        delivery: "consumed",
      },
      serverTimestamp: Date.now(),
    };
    this.creations.set(requestId, receipt);
    return receipt;
  }

  /** A new YA-owned session whose scripted reply starts at once. */
  private startSession(
    projectId: string,
    message: string,
    options: Json,
  ): DemoSession {
    const template = this.orderedSessions().find(
      (session) => session.projectId === projectId,
    );
    if (!template) throw new DemoHttpError(404, "Project not found");
    const provider =
      typeof options.provider === "string"
        ? options.provider
        : template.provider;
    const model = typeof options.model === "string" ? options.model : undefined;
    const id = generateUUID();
    const now = new Date().toISOString();
    const title = message.split("\n")[0]?.slice(0, 120) || "New session";
    const summary: Json = {
      id,
      title,
      fullTitle: message,
      createdAt: now,
      updatedAt: now,
      lastHumanTurnAt: now,
      provider,
      ...(model ? { model } : {}),
      projectId,
      projectName: template.repo,
      ownership: { owner: "self", processId: `demo-${id}` },
      hasUnread: false,
      isArchived: false,
      isStarred: false,
      initialPrompt: message,
      messageCount: 1,
    };
    const user: Json = {
      type: "user",
      uuid: generateUUID(),
      timestamp: now,
      message: { role: "user", content: message },
      turnIndex: 1,
    };
    const session: DemoSession = {
      id,
      key: null,
      projectId,
      repo: template.repo,
      provider,
      model,
      summary,
      inboxItem: {
        sessionId: id,
        projectId,
        projectName: template.repo,
        sessionTitle: title,
        updatedAt: now,
      },
      detail: {
        session: {
          ...summary,
          nativeSessionId: id,
          nativeSessionFamily: provider,
        },
        slashCommands: null,
        providerRuntimeStatus: null,
      },
      metadata: { session: { ...summary } },
      messages: [user],
      state: "in-turn",
      pending: null,
      onOpenScript: null,
      held: [],
      queue: [`reply:${template.repo}`],
      playing: false,
      eventSeq: 0,
      permissionMode:
        typeof options.mode === "string" ? options.mode : "default",
      modeVersion: 1,
    };
    this.sessions.set(id, session);
    this.sessionOrder.unshift(id);
    this.emitActivity("session-created", {
      type: "session-created",
      session: this.summaryOf(session),
      timestamp: now,
    });
    this.emitProcessState(session);
    // The reply plays whether or not anyone is watching, as a provider's
    // would; a viewer that opens later reads what has arrived so far.
    this.later(() => this.pump(session), 900);
    return session;
  }

  // ---------------------------------------------------------------------
  // Playback
  // ---------------------------------------------------------------------

  private later(run: () => void, ms: number): void {
    const handle = this.scheduler.setTimeout(() => {
      this.timers.delete(handle);
      if (!this.disposed) run();
    }, ms);
    this.timers.add(handle);
  }

  private pump(session: DemoSession): void {
    if (session.playing || this.sessions.get(session.id) !== session) return;
    const name = session.queue.shift();
    if (!name) {
      const held = session.held.shift();
      if (held && !session.pending) {
        this.append(session, held);
        session.queue.push(`reply:${session.repo}`);
        this.pump(session);
        return;
      }
      if (session.state === "in-turn") this.finishTurn(session);
      return;
    }
    const script = this.fixture.scripts[name];
    if (!script) {
      this.pump(session);
      return;
    }
    session.playing = true;
    this.replay += 1;
    const suffix = `-demo${this.replay}`;
    let text = JSON.stringify(script.messages);
    for (const id of script.ids) text = text.split(id).join(`${id}${suffix}`);
    const messages = JSON.parse(text) as Json[];
    const step = (index: number) => {
      if (this.sessions.get(session.id) !== session) return;
      const message = messages[index];
      if (!message) {
        session.playing = false;
        this.pump(session);
        return;
      }
      const next = () => step(index + 1);
      if (message.type === "assistant") {
        const content = (message.message as Json).content;
        const blocks = Array.isArray(content) ? (content as Json[]) : [];
        const text = blocks.find((block) => block.type === "text")?.text;
        if (typeof text === "string") {
          this.streamText(session, message, text, next);
          return;
        }
        this.later(() => {
          this.append(session, message);
          this.later(next, 250);
        }, 500);
        return;
      }
      // A tool result arrives once its call has "run".
      this.later(() => {
        this.append(session, message);
        next();
      }, 900);
    };
    step(0);
  }

  private streamText(
    session: DemoSession,
    message: Json,
    text: string,
    done: () => void,
  ): void {
    const messageId = String((message.message as Json).id ?? message.uuid);
    const emit = (event: Json) =>
      this.emitSession(session, "message", {
        type: "stream_event",
        uuid: generateUUID(),
        event,
      });
    emit({
      type: "message_start",
      message: { id: messageId, role: "assistant", model: session.model },
    });
    emit({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    const chunks = streamChunks(text);
    const tick = (index: number) => {
      if (this.sessions.get(session.id) !== session) return;
      const chunk = chunks[index];
      if (chunk === undefined) {
        emit({ type: "content_block_stop", index: 0 });
        emit({ type: "message_stop" });
        this.append(session, message);
        this.later(done, 200);
        return;
      }
      emit({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: chunk },
      });
      this.later(() => tick(index + 1), STREAM_CHUNK_MS);
    };
    this.later(() => tick(0), 450);
  }

  private append(session: DemoSession, message: Json): void {
    const previous = session.messages[session.messages.length - 1];
    const now = new Date().toISOString();
    const row: Json = {
      ...message,
      sessionId: session.id,
      timestamp: now,
      parentUuid: previous?.uuid ?? null,
    };
    session.messages = [...session.messages, row];
    session.summary.updatedAt = now;
    session.summary.messageCount = session.messages.length;
    const text = message.type === "assistant" ? textOf(message) : null;
    if (text) session.summary.lastAgentText = excerpt(text);
    this.emitSession(session, "message", row);
    this.emitActivity("session-updated", {
      type: "session-updated",
      sessionId: session.id,
      projectId: session.projectId,
      messageCount: session.messages.length,
      updatedAt: now,
      ...(text ? { lastAgentText: session.summary.lastAgentText } : {}),
      timestamp: now,
    });
  }

  private finishTurn(session: DemoSession): void {
    this.setState(session, "idle");
  }

  private setState(session: DemoSession, state: ProcessState): void {
    session.state = state;
    this.emitSession(session, "status", {
      sessionId: session.id,
      state,
      ...(session.pending ? { request: session.pending } : {}),
    });
    this.emitProcessState(session);
  }

  private emitProcessState(session: DemoSession): void {
    this.emitActivity("process-state-changed", {
      type: "process-state-changed",
      sessionId: session.id,
      projectId: session.projectId,
      activity: session.state,
      ...(session.pending ? { pendingInputType: "tool-approval" } : {}),
      timestamp: new Date().toISOString(),
    });
  }

  // ---------------------------------------------------------------------
  // Streams
  // ---------------------------------------------------------------------

  private emitSession(session: DemoSession, eventType: string, data: Json) {
    const handlers = this.sessionSubscribers.get(session.id);
    if (!handlers?.size) return;
    session.eventSeq += 1;
    const eventId = `demo-${session.eventSeq}`;
    for (const handler of [...handlers])
      handler.onEvent(eventType, eventId, data);
  }

  private emitActivity(eventType: string, data: Json): void {
    this.activitySeq += 1;
    const eventId = `demo-activity-${this.activitySeq}`;
    for (const handler of [...this.activity])
      handler.onEvent(eventType, eventId, data);
    if (
      eventType === "process-state-changed" ||
      eventType === "session-created" ||
      eventType === "session-updated" ||
      eventType === "session-metadata-changed" ||
      eventType === "session-seen"
    )
      this.emitFleetUpdated();
  }

  private sendConnected(sessionId: string, handlers: StreamHandlers): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      handlers.onError?.(new DemoHttpError(404, "Session not found"));
      return;
    }
    handlers.onOpen?.();
    session.eventSeq += 1;
    handlers.onEvent("connected", `demo-${session.eventSeq}`, {
      sessionId,
      processId: `demo-${sessionId}`,
      state: session.state,
      permissionMode: session.permissionMode,
      modeVersion: session.modeVersion,
      provider: session.provider,
      ...(session.model ? { model: session.model } : {}),
      deferredMessages: [],
      ...(session.pending ? { request: session.pending } : {}),
    });
  }

  /** Subscriptions open asynchronously, as a socket does. */
  private open(connected: () => void): void {
    this.later(connected, 16);
  }

  subscribeSession(sessionId: string, handlers: StreamHandlers): Subscription {
    let set = this.sessionSubscribers.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionSubscribers.set(sessionId, set);
    }
    set.add(handlers);
    this.startHeartbeat();
    this.open(() => {
      if (!this.sessionSubscribers.get(sessionId)?.has(handlers)) return;
      this.sendConnected(sessionId, handlers);
      const session = this.sessions.get(sessionId);
      if (session?.onOpenScript) {
        session.queue.push(session.onOpenScript);
        session.onOpenScript = null;
        this.later(() => this.pump(session), 700);
      }
    });
    return {
      close: () => {
        this.sessionSubscribers.get(sessionId)?.delete(handlers);
        if (!this.sessionSubscribers.get(sessionId)?.size)
          this.sessionSubscribers.delete(sessionId);
        if (!this.sessionSubscribers.size) this.stopHeartbeat();
      },
    };
  }

  subscribeActivity(handlers: StreamHandlers): Subscription {
    this.activity.add(handlers);
    this.open(() => {
      if (!this.activity.has(handlers)) return;
      handlers.onOpen?.();
      handlers.onEvent("connected", undefined, {
        timestamp: new Date().toISOString(),
      });
    });
    return { close: () => this.activity.delete(handlers) };
  }

  /** Watches with no demo traffic: glossary, worktree and session-watch. */
  subscribePassive(handlers: StreamHandlers): Subscription {
    this.passiveSubscriptions.add(handlers);
    this.open(() => {
      if (!this.passiveSubscriptions.has(handlers)) return;
      handlers.onOpen?.();
      handlers.onEvent("connected", undefined, {
        timestamp: new Date().toISOString(),
      });
    });
    return { close: () => this.passiveSubscriptions.delete(handlers) };
  }

  private startHeartbeat(): void {
    if (this.heartbeat !== null || this.disposed) return;
    this.heartbeat = this.scheduler.setTimeout(() => {
      this.heartbeat = null;
      for (const [sessionId, handlers] of this.sessionSubscribers) {
        const session = this.sessions.get(sessionId);
        if (!session) continue;
        for (const handler of [...handlers])
          handler.onEvent("heartbeat", undefined, {});
      }
      if (this.sessionSubscribers.size) this.startHeartbeat();
    }, HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat === null) return;
    this.scheduler.clearTimeout(this.heartbeat);
    this.heartbeat = null;
  }
}
