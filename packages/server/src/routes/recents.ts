import type {
  EnrichedRecentEntry,
  ProviderName,
  RecentSessionsResponse,
  UrlProjectId,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import { PRINCIPAL_VARIABLE, type Principal } from "../auth/principal.js";
import type { ISessionIndexService } from "../indexes/types.js";
import type { CodexSessionScanner } from "../projects/codex-scanner.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { RecentsService } from "../recents/index.js";
import {
  decodeProjectId,
  encodeProjectId,
  getProjectName,
} from "../projects/paths.js";
import type { RetainedItemsDeps } from "./retained-session-collections.js";
import { retainedSessionQuery } from "../services/retained-session-query.js";
import type { RetainedSessionCollections } from "../services/RetainedSessionCollections.js";
import type { CodexSessionReader } from "../sessions/codex-reader.js";
import { findSessionListSummaryAcrossProviders } from "../sessions/provider-resolution.js";
import type { GrokSessionReader } from "../sessions/grok-reader.js";
import type { PiSessionReader } from "../sessions/pi-reader.js";
import type { ISessionReader } from "../sessions/types.js";
import type { Project } from "../supervisor/types.js";
import {
  filedProjectId,
  listedProjectId,
} from "../metadata/session-working-project.js";
import { projectFolders } from "../projects/worktree-project-folding.js";

export interface RecentsDeps extends RetainedItemsDeps {
  recentsService: RecentsService;
  retainedCollections?: RetainedSessionCollections;
  scanner: ProjectScanner;
  readerFactory: (project: Project) => ISessionReader;
  sessionIndexService?: ISessionIndexService;
  codexScanner?: CodexSessionScanner;
  codexSessionsDir?: string;
  codexReaderFactory?: (projectPath: string) => CodexSessionReader;
  grokSessionsDir?: string;
  grokReaderFactory?: (projectPath: string) => GrokSessionReader;
  piSessionsDir?: string;
  piReaderFactory?: (projectPath: string) => PiSessionReader;
}

const UNRESOLVED_RECENT_GRACE_MS = 10 * 60 * 1000;

export function createRecentsRoutes(deps: RecentsDeps) {
  const routes = new Hono<{
    Variables: Record<typeof PRINCIPAL_VARIABLE, Principal>;
  }>();

  const listed = (projectId: UrlProjectId) =>
    listedProjectId(deps.sessionMetadataService, projectId);

  /**
   * The folders a visited session may be read from: the one the visit names,
   * then the project it is listed under and that project's worktrees.
   */
  const visitedFolders = (projectId: UrlProjectId) => {
    const worktrees =
      deps.sessionMetadataService?.worktreeLinks?.worktreesOf(
        listed(projectId),
      ) ?? [];
    return [
      ...new Set([
        projectId,
        listed(projectId),
        ...worktrees.map(encodeProjectId),
      ]),
    ];
  };

  // GET /api/recents - Get recent session visits with enriched data
  // Optional query param: ?limit=N (default: 50)
  routes.get("/", async (c) => {
    const limitParam = c.req.query("limit");
    const limit = limitParam ? Number.parseInt(limitParam, 10) : 50;

    const recents = deps.recentsService.getRecentsWithLimit(
      Math.min(limit, 100),
    );

    if (c.req.query("summaryMode") === "retained" && deps.retainedCollections) {
      const { sources, catalog } = await retainedSessionQuery(
        deps.retainedCollections,
        deps,
      ).recentVisits(recents.map((visit) => visit.sessionId));
      const bySession = new Map<string, typeof sources>();
      for (const row of sources) {
        const candidates = bySession.get(row.sessionId) ?? [];
        candidates.push(row);
        bySession.set(row.sessionId, candidates);
      }
      const projectDisplayName = deps.projectDisplayName ?? getProjectName;
      const enriched: RecentSessionsResponse["recents"] = [];
      const visits: NonNullable<RecentSessionsResponse["visits"]> = [];
      for (const entry of recents) {
        const sourcesForVisit = bySession.get(entry.sessionId) ?? [];
        const metadata = sourcesForVisit.length
          ? deps.sessionMetadataService?.getMetadata(entry.sessionId)
          : undefined;
        // A visit may name the worktree folder its session was once listed as.
        const visited = listed(entry.projectId as UrlProjectId);
        const candidates = sourcesForVisit.filter(
          (row) =>
            row.projectId === visited ||
            (metadata?.workingProjectId !== undefined &&
              listed(metadata.workingProjectId) === visited),
        );
        const row = candidates.length === 1 ? candidates[0] : undefined;
        // Missing from the retained catalog is not evidence of deletion. Do
        // not probe provider stores or prune the durable visit on this path.
        if (!row) {
          visits.push(entry);
          continue;
        }
        const projectId = filedProjectId(
          deps.sessionMetadataService,
          metadata,
          row.projectId as UrlProjectId,
        );
        visits.push({ ...entry, projectId });
        enriched.push({
          ...entry,
          projectId,
          projectName: projectDisplayName(
            projectId === row.projectId
              ? row.projectPath
              : decodeProjectId(projectId),
          ),
          provider: metadata?.provider ?? row.provider,
          ...(row.title !== undefined ? { title: row.title } : {}),
        });
      }
      const { refreshError, ...catalogStatus } = catalog;
      const principal = c.get(PRINCIPAL_VARIABLE);
      return c.json({
        recents: enriched,
        catalog:
          principal?.kind === "limited"
            ? catalogStatus
            : { ...catalogStatus, refreshError },
        visits,
      } satisfies RecentSessionsResponse);
    }

    // Load all projects once and build a lookup map
    const listedProjects = await deps.scanner.listProjects();
    const projectNames = new Map(listedProjects.map((p) => [p.id, p.name]));
    const allProjects = await projectFolders(
      deps.scanner,
      deps.sessionMetadataService?.worktreeLinks,
      listedProjects,
    );
    const projectMap = new Map(allProjects.map((p) => [p.id, p]));

    // Enrich each entry with session data
    const enriched: EnrichedRecentEntry[] = [];
    const unresolved: string[] = [];

    for (const entry of recents) {
      // Cast to UrlProjectId - the recents service stores strings but they are valid UrlProjectIds
      const projectId = entry.projectId as UrlProjectId;

      const candidates = visitedFolders(projectId).flatMap(
        (id) => projectMap.get(id) ?? [],
      );
      if (candidates.length === 0) {
        // Project no longer exists - skip this entry
        continue;
      }

      let resolved: Awaited<
        ReturnType<typeof findSessionListSummaryAcrossProviders>
      > = null;
      let project = candidates[0]!;
      for (const candidate of candidates) {
        project = candidate;
        resolved = await findSessionListSummaryAcrossProviders(
          candidate,
          entry.sessionId,
          candidate.id as UrlProjectId,
          {
            readerFactory: deps.readerFactory,
            identities: deps.sessionMetadataService?.identities,
            getRecordedProvider: (id) =>
              deps.sessionMetadataService?.getProvider?.(id),
            sessionIndexService: deps.sessionIndexService,
            codexSessionsDir: deps.codexSessionsDir,
            codexReaderFactory: deps.codexReaderFactory,
            grokSessionsDir: deps.grokSessionsDir,
            grokReaderFactory: deps.grokReaderFactory,
            piSessionsDir: deps.piSessionsDir,
            piReaderFactory: deps.piReaderFactory,
          },
          undefined,
        );
        if (resolved) break;
      }
      if (!resolved) {
        unresolved.push(entry.sessionId);
        continue;
      }

      enriched.push({
        sessionId: entry.sessionId,
        projectId: listed(projectId),
        visitedAt: entry.visitedAt,
        title: resolved.summary.title,
        projectName: projectNames.get(listed(projectId)) ?? project.name,
        provider: resolved.summary.provider as ProviderName,
      });
    }

    // Missing every provider costs a full search of each (over a second with
    // Codex), so an entry that never resolves would slow every listing for as
    // long as it stays recent. Fresh visits are kept: a session just started
    // may not have written its transcript yet.
    if (unresolved.length > 0) {
      await deps.recentsService.pruneUnresolved(
        unresolved,
        UNRESOLVED_RECENT_GRACE_MS,
      );
    }

    return c.json({ recents: enriched });
  });

  // DELETE /api/recents - Clear all recents
  routes.delete("/", async (c) => {
    await deps.recentsService.clear();
    return c.json({ cleared: true });
  });

  // POST /api/recents/visit - Record a session visit
  // Body: { sessionId: string, projectId: string }
  // The list is the install's, shared with the superuser, so a limited user's
  // visit is not recorded (topics/limited-users.md § Delivery v1).
  routes.post("/visit", async (c) => {
    const principal = c.get(PRINCIPAL_VARIABLE) as Principal | undefined;
    if (principal && principal.kind !== "superuser") {
      return c.json({ recorded: false });
    }
    let body: { sessionId?: string; projectId?: string } = {};
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    if (!body.sessionId || !body.projectId) {
      return c.json({ error: "sessionId and projectId are required" }, 400);
    }

    await deps.recentsService.recordVisit(body.sessionId, body.projectId);
    return c.json({ recorded: true });
  });

  return routes;
}
