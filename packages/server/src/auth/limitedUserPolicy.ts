/**
 * What a limited user may ask the API to do.
 *
 * Contract: topics/limited-users.md § Delivery v1 — Authorization.
 *
 * The rule is default-deny: a request path that is not listed here is
 * refused, so a route added later is unreachable for limited users until
 * someone lists it deliberately. Listed paths are then scoped — a project or
 * session outside the user's grants answers 404 rather than 403, because
 * whether a project exists is itself not the user's business.
 *
 * This module is pure: it decides from the method and the path, and hands
 * back what the caller must still resolve (a session's project). The path
 * must be the one the router matches handlers against (Hono's `c.req.path`,
 * already percent-decoded), never the raw URL pathname: `/api/%69ssues`
 * reaches the `/api/issues` handler, so the decision has to see it as that.
 *
 * A project grant comes only from the path. No route is opened by a
 * `projectId` query parameter, because most handlers ignore one.
 */

import type {
  LimitedUserGrants,
  ProjectAccessLevel,
} from "@yep-anywhere/shared";
import { projectAccessLevel } from "@yep-anywhere/shared";

/** What the request needs from the project it touches. */
export type RequiredAccess = "view" | "join" | "new-session";

export type LimitedRouteDecision =
  | { kind: "deny" }
  /** Allowed with no project scope (identity, version, catalogs). */
  | { kind: "allow" }
  | { kind: "detached-create" }
  /** Allowed when the named project grants at least `required`. */
  | {
      kind: "project";
      projectId: string;
      required: RequiredAccess;
      /** Optional projection for a successful project-scoped response. */
      filter?: FilteredListKind;
    }
  /**
   * Allowed when the session's project grants at least `required`. A `join`
   * requirement additionally needs the session to run sandboxed. A request
   * that `startsTurn` — makes the provider answer on the session's existing
   * context — also needs the session to be fresh, whoever started it.
   */
  | {
      kind: "session";
      sessionId: string;
      /** The project the path names beside it, which must be the session's. */
      urlProjectId?: string;
      required: RequiredAccess;
      startsTurn?: boolean;
    }
  /** Allowed, and the response is a list the caller must filter. */
  | { kind: "allow-filtered"; filter: FilteredListKind };

export type FilteredListKind =
  | "projects"
  | "project-queue"
  | "sessions"
  | "sidebar-sessions"
  | "inbox"
  | "recents"
  | "processes";

/**
 * Route families a limited user may never reach, listed ahead of the
 * allowances so a project-scoped-looking path cannot sneak one in.
 *
 * Issues & PRs spend the host's ticket-system credentials; bang commands run
 * outside the provider sandbox; file editing reads and writes any absolute
 * path in the host-wide local-file allow-set, which no project grant scopes,
 * and its rebuild route runs a registered command outside any session
 * sandbox; the rest are host administration, other people's devices, or grant
 * machinery.
 */
const DENIED_PREFIXES: readonly string[] = [
  "/api/issues",
  "/api/bang-commands",
  "/api/env-settings",
  "/api/server",
  "/api/server-admin",
  "/api/devices",
  "/api/device-bridge",
  "/api/computer-control",
  "/api/public-shares",
  "/api/public-file-shares",
  "/api/sharing",
  "/api/vhost",
  "/api/apps",
  "/api/security",
  "/api/host-agent-processes",
  "/api/agents",
  "/api/local-file",
  "/api/local-image",
  "/api/file-edit",
  "/api/artifacts",
  "/api/artifact-previews",
  "/api/glossary-artifacts",
  "/api/debug",
  "/api/dev",
  "/api/remote-access",
  "/api/network-binding",
  "/api/browser-debug",
  "/api/browser-settings-backup",
  "/api/connections",
  "/api/review",
  "/api/supervisor",
  "/api/desktop",
  "/api/onboarding",
  "/api/speech-vocabulary",
  "/api/timed-access",
];

/** Identity and catalog reads every principal needs to render the app. */
const PUBLIC_GET_PREFIXES: readonly string[] = [
  "/api/version",
  "/api/server-info",
  "/api/providers",
  "/api/provider-catalog",
  "/api/provider-host",
  "/api/auth/status",
  "/api/users/me",
  "/api/push/vapid-public-key",
  "/api/push/settings",
  "/api/push/subscriptions",
  "/api/browser-profiles",
  "/api/client",
  // Pinned third-party renderer code; no project content.
  "/api/pdfjs",
];

/** Writes that only touch the caller's own device or identity. */
const SELF_WRITE_PATHS: readonly string[] = [
  "/api/users/logout",
  "/api/auth/logout",
  "/api/push/subscribe",
  "/api/push/unsubscribe",
  "/api/client-logs",
];

/**
 * Status reads every client polls, carrying no project content: whether
 * onboarding is done, and whether public sharing is configured at all.
 * Listed ahead of the denied families they sit under.
 */
const READ_ONLY_STATUS_PATHS: readonly string[] = [
  "/api/onboarding",
  "/api/public-shares/status",
  "/api/status/workers",
  // Dev-server-only reload signals; absent from a production build.
  "/api/dev/status",
  "/api/dev/safe-restart",
];

/**
 * Dictation through the speech backends the superuser configured: the
 * streaming socket, batch transcription, a model prewarm, and the short-lived
 * xAI client secret the direct Grok method streams with. The raw xAI key
 * route stays refused even where the superuser shares it with their own
 * browsers, since a limited user could keep it; backend setup (install, GPU,
 * restart, and a status naming the host's working directory) and the learned
 * vocabulary, drawn from every session's text, stay the superuser's.
 */
const SPEECH_USE_ROUTES: readonly string[] = [
  "GET /api/speech/ws",
  "POST /api/speech/transcribe",
  "POST /api/speech/prewarm",
  "POST /api/speech/xai-client-secret",
];

/**
 * Project-scoped operations that act with the server account's authority
 * whatever the project's grant. Submitting a review sends a turn to, or
 * launches, whichever session its body names; the others run Git against the
 * repository's remotes outside any sandbox, with the host's credentials.
 */
const OWNER_PROJECT_PATHS: ReadonlySet<string> = new Set([
  "/review/submit",
  "/git/check-remote",
  "/git/pull",
  "/git/push",
]);

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function hasPrefix(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

/**
 * Session-scoped mutations a joiner may perform: sending and shaping turns in
 * an existing session, which must run sandboxed (the middleware checks). The
 * few others a limited user may perform need the project's new-session grant
 * and are listed below.
 */
const JOIN_SESSION_ACTIONS = new Set([
  "messages",
  "input",
  "mode",
  "mark-seen",
  "deferred",
  "steering",
  "pending-input",
  "interrupt",
  "approve",
  "approvals",
  "permissions",
  "queue",
  // Attaching an image or document is part of composing that turn.
  "upload",
  // Opening a server the session started in its sandbox: it acts on that
  // session's own process, as a turn does.
  "sandbox-apps",
  // An interactive preview of a file the session wrote: a bearer link to
  // that file's directory, confined by the route to the session's project
  // and sandbox temp (routes/session-path-scope.ts).
  "artifacts",
  "artifact-previews",
]);

/**
 * Session-scoped mutations a new-session grant adds to the join actions.
 * Every one here that starts or resumes a provider process applies the
 * limited launch policy at its route (auth/limitedLaunchPolicy.ts):
 * resume and reactivate, while fork and clone record the user as creator of
 * a transcript that only a policy-checked resume can run. Any other session
 * action is refused, including restart, recap, retitle, fork-summary, rewind,
 * clearloop, recovered-queue resume, session bang commands, and moving a
 * session between projects, so a launching route added later stays out of a
 * limited user's reach until it applies the policy and is listed here.
 */
const NEW_SESSION_SESSION_ACTIONS = new Set([
  "resume",
  "reactivate",
  "fork",
  "clone",
  "terminate",
  "archive",
  "done",
  "metadata",
  // Materializing staged attachments into a session's first turn.
  "attachments",
  // A turn sent to a cold session, redirected into a new session seeded with
  // a handoff; the source session launches nothing.
  "stale-handoff",
]);

/**
 * Actions that make the provider answer on the session's existing context:
 * a turn, an answer that continues one, or a resume carrying one. On a cold
 * session each re-reads the whole context without the prompt cache, which is
 * the cost the freshness cutoff exists to stop. Removing or steering a
 * deferred message is judged by its method below.
 */
const TURN_STARTING_ACTIONS = new Set([
  "messages",
  "input",
  "approve",
  "approvals",
  "queue",
  "resume",
]);

function startsTurn(action: string, method: string): boolean {
  if (TURN_STARTING_ACTIONS.has(action)) return true;
  // POST /deferred/:tempId/steer delivers a deferred message; DELETE drops it.
  return action === "deferred" && method === "POST";
}

/** What a session-scoped mutation needs, or null when it is refused. */
function sessionMutationRequirement(
  action: string,
  method: string,
): RequiredAccess | null {
  // Recomputes the list preview from the transcript a reader may already
  // read; it launches nothing and stores nothing.
  if (action === "refresh-preview" && method === "POST") return "view";
  if (JOIN_SESSION_ACTIONS.has(action)) return "join";
  if (NEW_SESSION_SESSION_ACTIONS.has(action)) return "new-session";
  // Dropping a restart-paused queued message launches nothing; resuming or
  // steering it does, through a path without the launch policy.
  if (action === "recovered-queue" && method === "DELETE") {
    return "new-session";
  }
  return null;
}

function sessionMutationDecision(
  session: { sessionId: string; urlProjectId?: string },
  action: string,
  method: string,
): LimitedRouteDecision {
  const required = sessionMutationRequirement(action, method);
  if (!required) return { kind: "deny" };
  return startsTurn(action, method)
    ? { kind: "session", ...session, required, startsTurn: true }
    : { kind: "session", ...session, required };
}

/**
 * What writing an attachment into a session needs. The HTTP upload actions
 * and the websocket's own `upload_start` message share it.
 */
export function sessionUploadDecision(
  urlProjectId: string,
  sessionId: string,
): Extract<LimitedRouteDecision, { kind: "session" }> {
  return { kind: "session", sessionId, urlProjectId, required: "join" };
}

export interface LimitedRouteRequest {
  method: string;
  /** The routed path: percent-decoded as the router matches it, no query. */
  path: string;
}

/** One path segment as the router's param decoding reads it, or null. */
function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** A request as every rule below reads it. */
interface RouteFacts {
  path: string;
  /** Upper-cased. */
  method: string;
  isRead: boolean;
}

/** One rule's answer, or null when the path is not that rule's to decide. */
type RouteRule = (request: RouteFacts) => LimitedRouteDecision | null;

const ALLOW: LimitedRouteDecision = { kind: "allow" };
const DENY: LimitedRouteDecision = { kind: "deny" };

function allowIf(condition: boolean): LimitedRouteDecision {
  return condition ? ALLOW : DENY;
}

function filteredRead(
  isRead: boolean,
  filter: FilteredListKind,
): LimitedRouteDecision {
  return isRead ? { kind: "allow-filtered", filter } : DENY;
}

// V0 application reads enforce project/session scope before pagination.
const V0_READ_PATHS =
  /^\/v0(?:\/(?:help|schema|me|servers(?:\/[^/]+(?:\/(?:access|capabilities|projects|providers|sessions(?:\/[^/]+(?:\/conversation(?:\/follow)?)?)?))?)?))?$/;

function v0Decision({ path, isRead }: RouteFacts): LimitedRouteDecision | null {
  if (isRead && V0_READ_PATHS.test(path)) return ALLOW;
  if (path === "/v0" || path.startsWith("/v0/")) return DENY;
  return null;
}

const DRAFT_ROUTES: readonly string[] = [
  "POST /api/drafts/read",
  "POST /api/drafts/write",
  "POST /api/drafts/clear",
  "GET /api/drafts/index",
  "GET /api/drafts/changes",
];

function unscopedDecision({
  path,
  method,
}: RouteFacts): LimitedRouteDecision | null {
  if (DRAFT_ROUTES.includes(`${method} ${path}`)) return ALLOW;
  if (path === "/health") return ALLOW;
  // The websocket upgrade itself. What may be subscribed over it, and what
  // its tunneled requests may do, is decided per message and per request by
  // this same policy.
  if (path === "/api/ws") return ALLOW;
  // Static client assets and the SPA shell; nothing principal-specific.
  if (!path.startsWith("/api/")) return ALLOW;
  return null;
}

/** Allowances under a family {@link deniedFamilyDecision} would refuse. */
function carvedOutDecision({
  path,
  method,
  isRead,
}: RouteFacts): LimitedRouteDecision | null {
  // Status reads with no project content. Refusing them would only make a
  // limited user's console a stream of 403s from polls the client makes
  // for everyone.
  if (READ_ONLY_STATUS_PATHS.includes(path)) return allowIf(isRead);
  // These handlers enforce creator ownership and the supplied project's grant.
  if (
    (path === "/api/artifacts/vhost-sites" &&
      ["GET", "POST"].includes(method)) ||
    (/^\/api\/artifacts\/vhost-sites\/[^/]+$/.test(path) && method === "DELETE")
  )
    return ALLOW;
  // The gallery filters by session grants and confines path reads to the
  // authorized session before resolving any file.
  if (
    isRead &&
    /^\/api\/media(?:\/[a-f0-9]{64}\/(?:thumb|content))?$/.test(path)
  )
    return ALLOW;
  return null;
}

function deniedFamilyDecision({
  path,
}: RouteFacts): LimitedRouteDecision | null {
  if (hasPrefix(path, DENIED_PREFIXES)) return DENY;
  // Provider sign-in signs the host's CLI into an account. Even its status
  // read carries a live device code that would sign the host into whichever
  // account enters it.
  if (/^\/api\/providers\/[^/]+\/login(?:\/|$)/.test(path)) return DENY;
  return null;
}

/** The caller's own device, identity and drafts. */
function ownAccountDecision({
  path,
  method,
  isRead,
}: RouteFacts): LimitedRouteDecision | null {
  if (SELF_WRITE_PATHS.includes(path)) return ALLOW;
  // The staging service isolates drafts by the authenticated acting account.
  if (
    (method === "GET" &&
      path === "/api/attachments/staging/drafts/upload/ws") ||
    (method === "POST" &&
      /^\/api\/attachments\/staging\/drafts\/[^/]+\/validate$/.test(path)) ||
    (method === "DELETE" &&
      /^\/api\/attachments\/staging\/drafts\/[^/]+\/[^/]+$/.test(path))
  )
    return ALLOW;
  // Everything else under user administration is the superuser's.
  if (path.startsWith("/api/users"))
    return allowIf(path === "/api/users/me" && isRead);
  if (path.startsWith("/api/auth"))
    return allowIf(path === "/api/auth/status" && isRead);
  return null;
}

/** Settings and catalogs the superuser configures and everyone may read. */
function hostCatalogDecision({
  path,
  method,
  isRead,
}: RouteFacts): LimitedRouteDecision | null {
  // Read the settings document, never write it. The route answers a
  // limited user with its projection, which withholds secrets and host
  // inventory. Every settings subpath (browser backup, remote executors,
  // cache-billing events, file-access and host-awake status) is host
  // administration and falls to the default deny.
  if (path === "/api/settings") return allowIf(isRead);
  // The browser defaults published for limited users are theirs to read;
  // only the superuser publishes them.
  if (path === "/api/settings/limited-user-defaults") return allowIf(isRead);
  if (hasPrefix(path, PUBLIC_GET_PREFIXES)) return allowIf(isRead);
  if (SPEECH_USE_ROUTES.includes(`${method} ${path}`)) return ALLOW;
  // The receipt handler looks up only this authenticated principal's key.
  if (isRead && /^\/api\/session-creations\/[^/]+$/.test(path)) return ALLOW;
  return null;
}

/** `/api/projects/:projectId/sessions/:sessionId` and everything below it. */
function projectSessionDecision(
  { method, isRead }: RouteFacts,
  projectId: string,
  sessionSegment: string,
  subpath: string | undefined,
): LimitedRouteDecision {
  const sessionId = decodeSegment(sessionSegment);
  if (sessionId === null) return DENY;
  // A GET only because it opens a socket; what it opens writes files.
  if (subpath === "upload/ws") {
    return sessionUploadDecision(projectId, sessionId);
  }
  if (
    isRead ||
    // Returns complete copies of messages the reader's own session detail
    // read may already return. It is a POST only for its list of IDs, so
    // unlike the other `messages` actions it starts no turn.
    (method === "POST" && subpath === "messages/hydrate")
  ) {
    return {
      kind: "session",
      sessionId,
      urlProjectId: projectId,
      required: "view",
    };
  }
  return sessionMutationDecision(
    { sessionId, urlProjectId: projectId },
    sessionAction(subpath),
    method,
  );
}

/** The first segment of what follows a session id. */
function sessionAction(subpath: string | undefined): string {
  return (subpath ?? "").split("/")[0] ?? "";
}

/** `/api/projects/:projectId` and everything below it. */
function projectScopedDecision(
  request: RouteFacts,
): LimitedRouteDecision | null {
  const { method, isRead } = request;
  const projectScoped = request.path.match(/^\/api\/projects\/([^/]+)(\/.*)?$/);
  if (!projectScoped) return null;
  const projectId = decodeSegment(projectScoped[1] as string);
  if (projectId === null) return DENY;
  const rest = projectScoped[2] ?? "";
  if (OWNER_PROJECT_PATHS.has(rest)) return DENY;
  // Seeing a project is enough to open its app and to start it; stopping
  // it stays with the default new-session requirement below.
  if ((rest === "/app/open" || rest === "/app/start") && method === "POST")
    return { kind: "project", projectId, required: "view" };
  // Copying reads the project and writes only under the user's own
  // project directory, which the copy route enforces.
  if (rest === "/copy" && method === "POST")
    return { kind: "project", projectId, required: "view" };
  // Creating a session in this project. Checked before the session-scoped
  // match below, whose `[^/]+` would otherwise read "create" as an id.
  const createsSession =
    rest === "/sessions" ||
    rest === "/sessions/create" ||
    rest === "/session-creations";
  const sessionScoped = createsSession
    ? null
    : rest.match(/^\/sessions\/([^/]+)(\/(.*))?$/);
  if (sessionScoped) {
    return projectSessionDecision(
      request,
      projectId,
      sessionScoped[1] as string,
      sessionScoped[3],
    );
  }
  return {
    kind: "project",
    projectId,
    required: isRead ? "view" : "new-session",
  };
}

/** The project collection and the operations that add to it. */
function projectCollectionDecision({
  path,
  method,
  isRead,
}: RouteFacts): LimitedRouteDecision | null {
  if (path === "/api/projects") {
    if (isRead) return { kind: "allow-filtered", filter: "projects" };
    // POST adds a project. Whether this user may add one, and where, is a
    // path question this pure decision cannot see: the route holds them to
    // their configured directory and refuses when they have none
    // (routes/project-creation.ts, topics/limited-users.md § Delivery v1).
    return method === "POST" ? ALLOW : DENY;
  }
  // The creation route enforces template/root grants and operation ownership.
  if (
    (isRead && path === "/api/project-templates/choices") ||
    (method === "POST" && path === "/api/project-templates/operations") ||
    (isRead && /^\/api\/project-templates\/operations\/[^/]+$/.test(path))
  )
    return ALLOW;
  return null;
}

/** Session paths that name no project. */
function sessionDecision({
  path,
  method,
  isRead,
}: RouteFacts): LimitedRouteDecision | null {
  if (
    method === "POST" &&
    (path === "/api/sessions" ||
      path === "/api/sessions/create" ||
      path === "/api/session-creations")
  ) {
    return { kind: "detached-create" };
  }
  if (path === "/api/sessions") return filteredRead(isRead, "sessions");
  if (path === "/api/sessions/sidebar")
    return filteredRead(isRead, "sidebar-sessions");
  const sessionScoped = path.match(/^\/api\/sessions\/([^/]+)(\/(.*))?$/);
  if (!sessionScoped) return null;
  const sessionId = decodeSegment(sessionScoped[1] as string);
  if (sessionId === null) return DENY;
  if (isRead) return { kind: "session", sessionId, required: "view" };
  return sessionMutationDecision(
    { sessionId },
    sessionAction(sessionScoped[3]),
    method,
  );
}

/** Install-wide collections, filtered to what the caller may see. */
function collectionDecision({
  path,
  method,
  isRead,
}: RouteFacts): LimitedRouteDecision | null {
  if (path === "/api/inbox" || path.startsWith("/api/inbox/"))
    return filteredRead(isRead, "inbox");
  // The recents list is the install's, shared with the superuser: reading
  // it is filtered, clearing it is refused.
  if (path === "/api/recents") return filteredRead(isRead, "recents");
  // Every session page posts its visit. The route records nothing for a
  // limited user and says so, rather than every open drawing a 403.
  if (path === "/api/recents/visit" && method === "POST") return ALLOW;
  if (path === "/api/processes") return filteredRead(isRead, "processes");
  // The stream delegates only to canonical filtered collection reads with the
  // original authentication. It exposes no activity/status inventory.
  // `/api/activity/*` is otherwise not listed: its REST reads are watcher
  // status and every connected tab and browser profile, host inventory that
  // carries no project to filter by. The activity channel itself runs over
  // /api/ws.
  if (path === "/api/activity/collections") return allowIf(isRead);
  return null;
}

function projectQueueDecision({
  path,
  method,
  isRead,
}: RouteFacts): LimitedRouteDecision | null {
  // The route already builds the global queue from the caller's granted
  // projects (routes/project-queue.ts), so other projects' statuses and
  // titles are never computed for them; this allowlist projection is the
  // fail-closed backstop for any response field added later.
  if (path === "/api/project-queue")
    return filteredRead(isRead, "project-queue");
  const promoteNow = path.match(/^\/api\/project-queue\/([^/]+)\/promote-now$/);
  if (promoteNow && method === "POST") {
    const projectId = decodeSegment(promoteNow[1] as string);
    if (projectId === null) return DENY;
    return {
      kind: "project",
      projectId,
      required: "new-session",
      filter: "project-queue",
    };
  }
  // Pausing and resuming dispatch are host-wide, and nothing else under
  // /api/project-queue is listed.
  return null;
}

/**
 * The rules in the order they decide; the first answer wins. Order is part of
 * the policy: the carve-outs precede the denied families they sit under, and
 * those precede every scoped allowance. A path no rule answers is refused.
 */
const ROUTE_RULES: readonly RouteRule[] = [
  v0Decision,
  unscopedDecision,
  carvedOutDecision,
  deniedFamilyDecision,
  ownAccountDecision,
  hostCatalogDecision,
  projectScopedDecision,
  projectCollectionDecision,
  sessionDecision,
  collectionDecision,
  projectQueueDecision,
];

/** Decide what a limited principal's request needs, or that it is refused. */
export function decideLimitedRoute(
  request: LimitedRouteRequest,
): LimitedRouteDecision {
  const method = request.method.toUpperCase();
  const facts: RouteFacts = {
    path: request.path,
    method,
    isRead: READ_METHODS.has(method),
  };
  for (const rule of ROUTE_RULES) {
    const decision = rule(facts);
    if (decision) return decision;
  }
  return DENY;
}

/** Whether a grant level satisfies what the route needs. */
export function satisfies(
  level: ProjectAccessLevel,
  required: RequiredAccess,
): boolean {
  switch (required) {
    case "view":
      return level !== "none";
    case "join":
      return level === "join" || level === "new-session";
    case "new-session":
      return level === "new-session";
  }
}

/** Access a limited user has to one project, from their grants. */
export function levelFor(
  grants: LimitedUserGrants,
  projectId: string,
): ProjectAccessLevel {
  return projectAccessLevel(grants, projectId);
}
