import { isUrlProjectId } from "@yep-anywhere/shared";
import type {
  ClearMediaGalleryCacheResult,
  MediaGalleryQuery,
  MediaGalleryStatus,
} from "@yep-anywhere/shared/media-gallery";
import { Hono, type MiddlewareHandler } from "hono";
import { levelFor } from "../auth/limitedUserPolicy.js";
import { PRINCIPAL_VARIABLE, type Principal } from "../auth/principal.js";
import type { SessionAccessResolver } from "../auth/sessionAccess.js";
import {
  decodeMediaCursor,
  type MediaIndexService,
} from "../media/MediaIndexService.js";
import {
  serveMediaGalleryItem,
  type MediaGalleryContentDeps,
} from "./media-gallery-content.js";

interface MediaGalleryRoutesDeps extends MediaGalleryContentDeps {
  index: MediaIndexService;
  isEnabled?: () => boolean;
  isFfmpegAvailable?: (forceRefresh?: boolean) => Promise<boolean>;
  sessionAccess: Pick<SessionAccessResolver, "resolve">;
  hiddenProjects(username: string): Promise<ReadonlySet<string>>;
}

export function createMediaGalleryRoutes(deps: MediaGalleryRoutesDeps) {
  const routes = new Hono<{
    Variables: Record<typeof PRINCIPAL_VARIABLE, Principal>;
  }>();
  const isEnabled = deps.isEnabled ?? (() => true);
  const requireEnabled: MiddlewareHandler = async (c, next) =>
    isEnabled() ? next() : c.json({ error: "Media gallery is disabled" }, 403);

  routes.get("/media/status", async (c) => {
    const principal = c.get(PRINCIPAL_VARIABLE);
    if (!principal) return c.json({ error: "Unauthorized" }, 401);
    if (principal.kind !== "superuser")
      return c.json({ error: "Administrator access required" }, 403);
    const forceRefresh = c.req.query("refresh") === "1";
    const [ffmpegAvailable, thumbStats] = await Promise.all([
      deps.isFfmpegAvailable
        ? deps.isFfmpegAvailable(forceRefresh)
        : Promise.resolve(false),
      deps.thumbnails.stats(),
    ]);
    const status: MediaGalleryStatus = {
      ffmpegAvailable,
      cache: {
        indexedItems: deps.index.count(),
        thumbnailCount: thumbStats.thumbnailCount,
        thumbnailBytes: thumbStats.thumbnailBytes,
      },
    };
    c.header("Cache-Control", "private, no-store");
    return c.json(status);
  });

  routes.delete("/media/cache", async (c) => {
    const principal = c.get(PRINCIPAL_VARIABLE);
    if (!principal) return c.json({ error: "Unauthorized" }, 401);
    if (principal.kind !== "superuser")
      return c.json({ error: "Administrator access required" }, 403);
    const [clearedItems, clearedThumbs] = await Promise.all([
      deps.index.clear(),
      deps.thumbnails.clear(),
    ]);
    const result: ClearMediaGalleryCacheResult = {
      clearedItems,
      clearedThumbnails: clearedThumbs.clearedThumbnails,
      freedBytes: clearedThumbs.freedBytes,
    };
    c.header("Cache-Control", "private, no-store");
    return c.json(result);
  });

  routes.get("/media", requireEnabled, async (c) => {
    const principal = c.get(PRINCIPAL_VARIABLE);
    if (!principal) return c.json({ error: "Unauthorized" }, 401);
    const raw = c.req.query();
    const { projectId, sessionId, cursor, search } = raw;
    const mediaKind = raw.mediaKind ?? "all";
    const sourceKind = raw.sourceKind ?? "all";
    const limit = raw.limit === undefined ? 48 : Number(raw.limit);
    const after = cursor === undefined ? undefined : decodeMediaCursor(cursor);
    if (
      (projectId !== undefined && !isUrlProjectId(projectId)) ||
      (sessionId !== undefined && (!sessionId || sessionId.length > 256)) ||
      !(
        mediaKind === "all" ||
        mediaKind === "image" ||
        mediaKind === "video"
      ) ||
      !(
        sourceKind === "all" ||
        sourceKind === "attachment" ||
        sourceKind === "tool_result" ||
        sourceKind === "markdown_path"
      ) ||
      (raw.dedup !== undefined &&
        raw.dedup !== "true" &&
        raw.dedup !== "false") ||
      !Number.isFinite(limit) ||
      (cursor !== undefined && !after) ||
      (search?.length ?? 0) > 512
    )
      return c.json({ error: "Invalid media gallery query" }, 400);
    const facts = sessionId
      ? await deps.sessionAccess.resolve(sessionId)
      : undefined;
    if (
      sessionId &&
      (!facts ||
        (projectId && projectId !== facts.projectId) ||
        (principal.kind === "limited" &&
          facts.createdByUser !== principal.username &&
          levelFor(principal.grants, facts.projectId) === "none"))
    )
      return c.json({ error: "Session not found" }, 404);
    const hidden =
      principal.kind === "limited" && !sessionId && !projectId
        ? await deps.hiddenProjects(principal.username)
        : undefined;
    const query: MediaGalleryQuery = {
      projectId,
      sessionId,
      mediaKind,
      sourceKind,
      search: search?.trim(),
      dedup: raw.dedup === "true",
      limit: Math.max(1, Math.min(100, Math.trunc(limit))),
    };
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await deps.index.list(
        query,
        (session) => {
          if (facts && facts.projectId !== session.projectId) return false;
          return (
            principal.kind === "superuser" ||
            (!hidden?.has(session.projectId) &&
              (session.owner === principal.username ||
                levelFor(principal.grants, session.projectId) !== "none"))
          );
        },
        after,
        c.req.raw.signal,
      ),
    );
  });

  const authorizedItem = async (
    id: string,
    principal: Principal | undefined,
  ) => {
    if (!principal || !/^[a-f\d]{64}$/.test(id)) return;
    const item = deps.index.store.get(id);
    if (!item) return;
    const facts = await deps.sessionAccess.resolve(item.sessionId);
    if (
      !facts ||
      facts.projectId !== item.projectId ||
      (principal.kind === "limited" &&
        facts.createdByUser !== principal.username &&
        levelFor(principal.grants, facts.projectId) === "none")
    )
      return;
    const session = await deps.index.findSession(item.sessionId);
    if (
      session?.projectId === item.projectId &&
      session.provider === item.provider
    )
      return item;
    return undefined;
  };

  routes.get("/media/:id/thumb", requireEnabled, async (c) => {
    const item = await authorizedItem(
      c.req.param("id"),
      c.get(PRINCIPAL_VARIABLE),
    );
    return item
      ? serveMediaGalleryItem(c, item, true, deps)
      : c.json({ error: "Media not found" }, 404);
  });
  routes.get("/media/:id/content", requireEnabled, async (c) => {
    const item = await authorizedItem(
      c.req.param("id"),
      c.get(PRINCIPAL_VARIABLE),
    );
    return item
      ? serveMediaGalleryItem(c, item, false, deps)
      : c.json({ error: "Media not found" }, 404);
  });
  return routes;
}
