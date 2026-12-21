import { realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SessionAccessResolver } from "../auth/sessionAccess.js";
import {
  getAllowedFilePaths,
  shouldIncludeProjects,
} from "../middleware/file-access.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { createLocalFileRoutes } from "../routes/local-file.js";
import { createLocalImageRoutes } from "../routes/local-image.js";
import { createMediaGalleryRoutes } from "../routes/media-gallery.js";
import { isPathInsideDirectory } from "../routes/local-resource-policy.js";
import type { SessionPathScopeResolver } from "../routes/session-path-scope.js";
import type { RetainedSessionCollections } from "../services/RetainedSessionCollections.js";
import { projectCatalogIdentities } from "../sessions/catalog-identity.js";
import { sessionCatalogRowKey } from "../sessions/catalog-types.js";
import type { CodexSessionReader } from "../sessions/codex-reader.js";
import { resolveCodexRolloutLineage } from "../sessions/codex-rollout-lineage.js";
import type { SqliteDatabase } from "../storage/sqlite.js";
import type { Process } from "../supervisor/Process.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import {
  MediaIndexService,
  type MediaCatalogRow,
} from "./MediaIndexService.js";
import { MediaIndexStore } from "./MediaIndexStore.js";
import { MediaThumbnailService } from "./MediaThumbnailService.js";
import type { ToolResultMediaStore } from "./ToolResultMediaStore.js";
import { Hono } from "hono";

interface MediaGalleryRuntimeOptions {
  dataDir: string;
  database: SqliteDatabase;
  catalog: RetainedSessionCollections;
  metadata?: SessionMetadataService;
  supervisor: Pick<Supervisor, "getAllProcesses" | "getProcessForSession">;
  codexReader: (
    projectPath: string,
    nativeScope?: string,
  ) => CodexSessionReader;
  scanner: ProjectScanner;
  storagePolicy: ProjectStoragePolicy;
  media: ToolResultMediaStore;
  scope: SessionPathScopeResolver;
  sessionAccess: SessionAccessResolver;
  hiddenProjects(username: string): Promise<ReadonlySet<string>>;
}

export function createMediaGalleryRuntime(options: MediaGalleryRuntimeOptions) {
  const { catalog, metadata, media, dataDir } = options;
  const processSession = (process: Process): MediaCatalogRow => ({
    sessionId: process.sessionId,
    projectId: process.projectId,
    provider: process.provider,
  });
  const index = new MediaIndexService(new MediaIndexStore(options.database), {
    async changes(mark, signal) {
      const changes = await catalog.readChanges(mark);
      const projected = await projectCatalogIdentities(
        changes.rows,
        metadata,
        signal,
      );
      const rows = projected.map((row) => {
        const key = sessionCatalogRowKey({
          ...row,
          sessionId: row.nativeSessionId,
        });
        return [
          key,
          {
            sessionId: row.sessionId,
            projectId: row.projectId,
            provider: row.provider ?? row.catalogFamily,
            sessionTitle: row.title ?? undefined,
            projectName: row.projectName,
            source: row,
          },
        ] as const;
      });
      const keys = new Set(rows.map(([key]) => key));
      return {
        mark: {
          catalogEpoch: changes.catalogEpoch,
          catalogGeneration: changes.catalogGeneration,
        },
        full: changes.full,
        rows,
        removed: [
          ...changes.removed.map(sessionCatalogRowKey),
          ...changes.rows
            .map(sessionCatalogRowKey)
            .filter((key) => !keys.has(key)),
        ],
      };
    },
    discovering: () => catalog.getState().refreshing,
    transient: media,
    live: () => options.supervisor.getAllProcesses().map(processSession),
    liveSession: (id) => {
      const process = options.supervisor.getProcessForSession(id);
      return process && process.sessionId === id
        ? processSession(process)
        : undefined;
    },
    current: (ids) => metadata?.getMetadataBatch(ids),
    async segments(row, signal) {
      if (row.location.kind !== "file") return [];
      const path = row.location.path;
      if (row.catalogFamily === "grok") {
        const updates = join(dirname(path), "updates.jsonl");
        const [directory, resolved] = await Promise.all([
          realpath(dirname(path)),
          realpath(updates).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          }),
        ]);
        if (
          !resolved ||
          !isPathInsideDirectory(resolved, directory) ||
          !(await stat(resolved)).isFile()
        )
          return [];
        return [{ path: resolved }];
      }
      if (row.catalogFamily !== "codex") return [{ path }];
      const lineage = await resolveCodexRolloutLineage({
        requestedSessionId: row.nativeSessionId,
        leafFilePath: path,
        resolveRolloutPath: (id) =>
          options
            .codexReader(row.projectPath, row.nativeStorageScope)
            .getSessionFilePath(id),
        maxSegments: 32,
        signal,
      });
      return lineage.referenceBacked
        ? lineage.segments.map((segment) => ({
            path: segment.filePath,
            end: segment.end?.end_byte_offset,
            ordinal: true,
          }))
        : [{ path }];
    },
  });
  media.setGalleryObserver((process, message) => {
    index.observe(process, processSession(process), message, !process.executor);
  });
  const cacheSetting = process.env.YEP_MEDIA_THUMB_CACHE_MAX_BYTES;
  const cacheBytes = cacheSetting?.length ? Number(cacheSetting) : undefined;
  const thumbnails = new MediaThumbnailService(
    dataDir,
    cacheBytes !== undefined &&
      Number.isSafeInteger(cacheBytes) &&
      cacheBytes >= 0
      ? cacheBytes
      : undefined,
  );
  const routes = new Hono();
  routes.route(
    "/",
    createMediaGalleryRoutes({
      ...options,
      index,
      thumbnails,
    }),
  );
  const local = {
    allowedPaths: getAllowedFilePaths,
    includeProjects: shouldIncludeProjects,
    scanner: options.scanner,
  };
  routes.route("/local-image", createLocalImageRoutes(local));
  routes.route("/local-file", createLocalFileRoutes(local));
  return {
    routes,
    close: () => {
      media.close();
      return index.close();
    },
  };
}
