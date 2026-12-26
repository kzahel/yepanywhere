import { realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DEFAULT_MEDIA_GALLERY_SETTINGS,
  normalizeMediaGallerySettings,
  type MediaGallerySettings,
} from "@yep-anywhere/shared/media-gallery";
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
import { createToolResultMediaRoutes } from "../routes/tool-result-media.js";
import type { SessionPathScopeResolver } from "../routes/session-path-scope.js";
import type { RetainedSessionCollections } from "../services/RetainedSessionCollections.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import { resolvePhysicalBrainTranscriptPath } from "../sessions/antigravity-subagent-links.js";
import {
  projectCatalogIdentities,
  type ProjectedCatalogRow,
} from "../sessions/catalog-identity.js";
import { sessionCatalogRowKey } from "../sessions/catalog-types.js";
import { codexRootFileIndex } from "../sessions/codex-root-file-index.js";
import {
  readCodexSessionMeta,
  resolveCodexRolloutLineage,
} from "../sessions/codex-rollout-lineage.js";
import { readFirstLine } from "../utils/jsonl.js";
import type { SqliteDatabase } from "../storage/sqlite.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import {
  MediaIndexService,
  type MediaAppendBudget,
  type MediaAppendSegment,
  type MediaCatalogRow,
} from "./MediaIndexService.js";
import { MediaIndexStore } from "./MediaIndexStore.js";
import type { MediaThumbnailService } from "./MediaThumbnailService.js";
import type {
  GalleryProcess,
  ToolResultMediaStore,
} from "./ToolResultMediaStore.js";
import { detectFfmpeg, extractVideoFramePng } from "./ffmpeg-thumbnail.js";
import { Hono } from "hono";
import { listedProjectId } from "../metadata/session-working-project.js";
import type { UrlProjectId } from "@yep-anywhere/shared";

interface MediaGalleryRuntimeOptions {
  thumbnails: MediaThumbnailService;
  serverSettingsService?: Pick<ServerSettingsService, "getSettings">;
  database: SqliteDatabase;
  catalog: RetainedSessionCollections;
  metadata?: SessionMetadataService;
  supervisor: Pick<Supervisor, "getAllProcesses" | "getProcessForSession">;
  codexSessionsDir: string;
  scanner: ProjectScanner;
  storagePolicy: ProjectStoragePolicy;
  media: ToolResultMediaStore;
  scope: SessionPathScopeResolver;
  sessionAccess: SessionAccessResolver;
  hiddenProjects(username: string): Promise<ReadonlySet<string>>;
}

export async function resolveAntigravityMediaSegments(
  row: ProjectedCatalogRow,
  signal: AbortSignal,
): Promise<{ path: string }[]> {
  if (row.location.kind !== "file") return [];
  signal.throwIfAborted();
  const transcript = await resolvePhysicalBrainTranscriptPath(
    dirname(row.location.path),
    row.nativeSessionId,
    "transcript_full.jsonl",
  );
  signal.throwIfAborted();
  if (transcript.status !== "ok") return [];
  try {
    const info = await stat(transcript.physicalTranscript);
    signal.throwIfAborted();
    return info.isFile() ? [{ path: transcript.physicalTranscript }] : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function resolveCodexMediaSegments(
  path: string,
  nativeSessionId: string,
  sessionsDir: string,
  signal: AbortSignal,
  budget: MediaAppendBudget,
): Promise<MediaAppendSegment[] | undefined> {
  const fileIndex = codexRootFileIndex(sessionsDir);
  const deferred = new Error("Codex media source deferred");
  try {
    const lineage = await resolveCodexRolloutLineage({
      requestedSessionId: nativeSessionId,
      leafFilePath: path,
      // Reuse observed ancestors without enumerating stores.
      resolveRolloutPath: async (id) => {
        const ancestor = fileIndex.knownRolloutPath(id);
        if (!ancestor?.endsWith(".jsonl")) throw deferred;
        return ancestor;
      },
      maxSegments: 32,
      signal,
      readMeta: (path) =>
        readCodexSessionMeta(path, async (path, maxBytes) => {
          if (
            budget.bytesLeft < maxBytes ||
            performance.now() >= budget.deadline
          )
            throw deferred;
          const line = await readFirstLine(path, maxBytes, {
            signal,
            deadline: budget.deadline,
            onBytesRead: (bytes) => {
              budget.bytesLeft -= bytes;
            },
          });
          if (!line) throw deferred;
          return line;
        }),
    });
    return lineage.referenceBacked
      ? lineage.segments.map((segment) => ({
          path: segment.filePath,
          end: segment.end?.end_byte_offset,
          ordinal: true,
        }))
      : [{ path }];
  } catch (error) {
    if (error !== deferred) throw error;
    // Leave the checkpoint pending for a later pass.
    return undefined;
  }
}

export function createMediaGalleryRuntime(options: MediaGalleryRuntimeOptions) {
  const { catalog, metadata, media, thumbnails } = options;
  const getSettings = (): MediaGallerySettings => {
    const raw = options.serverSettingsService?.getSettings?.().mediaGallery;
    return raw === undefined
      ? DEFAULT_MEDIA_GALLERY_SETTINGS
      : normalizeMediaGallerySettings(raw);
  };
  const processSession = (process: GalleryProcess): MediaCatalogRow => ({
    sessionId: process.sessionId,
    projectId: process.projectId,
    provider: process.provider,
  });
  const index = new MediaIndexService(new MediaIndexStore(options.database), {
    getSettings,
    async changes(mark, signal) {
      const settings = getSettings();
      const changes = await catalog.readChanges(
        mark,
        settings.enabled && settings.backfill === "recent",
      );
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
    listedProjectId: (id) => listedProjectId(metadata, id as UrlProjectId),
    async segments(row, signal, budget) {
      if (row.location.kind !== "file") return [];
      const path = row.location.path;
      if (row.catalogFamily === "antigravity")
        return resolveAntigravityMediaSegments(row, signal);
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
      return resolveCodexMediaSegments(
        path,
        row.nativeSessionId,
        row.nativeStorageScope ?? options.codexSessionsDir,
        signal,
        budget,
      );
    },
  });
  media.setGalleryObserver((process, message) => {
    if (!getSettings().enabled) return;
    index.observe(process, processSession(process), message);
  });
  const routes = new Hono();
  routes.route(
    "/",
    createMediaGalleryRoutes({
      ...options,
      index,
      isEnabled: () => getSettings().enabled,
      videoThumbnailsEnabled: () => getSettings().videoThumbnails,
      isFfmpegAvailable: (forceRefresh) => detectFfmpeg({ forceRefresh }),
      extractVideoFrame: async (filePath) =>
        (await detectFfmpeg()) ? extractVideoFramePng(filePath) : undefined,
    }),
  );
  const local = {
    allowedPaths: getAllowedFilePaths,
    includeProjects: shouldIncludeProjects,
    scanner: options.scanner,
  };
  routes.route(
    "/local-image",
    createLocalImageRoutes({ ...local, thumbnails }),
  );
  routes.route("/local-file", createLocalFileRoutes(local));
  routes.route(
    "/",
    createToolResultMediaRoutes({
      scanner: options.scanner,
      store: media,
      thumbnails,
      metadata,
    }),
  );
  return {
    routes,
    applySettings: (settings: MediaGallerySettings) =>
      index.applySettings(settings),
    close: () => {
      media.close();
      return index.close();
    },
  };
}
