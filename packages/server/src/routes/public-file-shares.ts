import {
  DEFAULT_RELAY_URL,
  isUrlProjectId,
  normalizeRelayUrl,
  toUrlProjectId,
  type CreatePublicFileShareRequest,
  type CreatePublicFileShareResponse,
  type PublicFileShareListResponse,
  type RevokePublicShareResponse,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { decodeProjectId } from "../projects/paths.js";
import type { PublicShareService } from "../services/PublicShareService.js";
import { expandHomePath } from "../utils/expandHomePath.js";
import {
  buildPublicShareViewerUrl,
  resolveYaClientBaseUrl,
} from "../utils/publicShareViewerUrl.js";
import { findFileOwner } from "./file-owner.js";
import type { RelayConfigForPublicShare } from "./public-share-access.js";
import { normalizePublicShareProjectFilePath } from "./public-share-project-files.js";

export interface PublicFileShareRoutesDeps {
  publicShareService: PublicShareService;
  /**
   * Registered project roots, so an absolute path viewed from another
   * project's viewer is shared under the project that owns it. A path inside
   * no registered project is refused.
   */
  listProjectRoots?: () => Promise<readonly string[]>;
  fetchProjectFile?: (
    projectId: UrlProjectId,
    path: string,
    options: { raw?: boolean },
  ) => Promise<Response>;
  getPublicSharesEnabled?: () => boolean;
  getRemoteAccessEnabled?: () => boolean;
  getRelayConfig?: () => RelayConfigForPublicShare | null;
  getYaClientBaseUrl?: () => string | null | undefined;
  /** @deprecated Use getYaClientBaseUrl. */
  getPublicShareViewerBaseUrl?: () => string | null | undefined;
}

async function parseFileTarget(
  deps: PublicFileShareRoutesDeps,
  projectId: unknown,
  rawPath: unknown,
): Promise<{ path: string; projectId: UrlProjectId } | { error: string }> {
  if (typeof projectId !== "string" || !isUrlProjectId(projectId)) {
    return { error: "Invalid project ID format" };
  }
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return { error: "path is required" };
  }
  let projectRoot: string;
  try {
    projectRoot = decodeProjectId(projectId);
  } catch {
    return { error: "Invalid project ID format" };
  }
  const path = expandHomePath(rawPath);
  const normalized = normalizePublicShareProjectFilePath(path, projectRoot);
  if (normalized) return { projectId, path: normalized };
  // The viewer may show an absolute path from another project; the grant
  // belongs to the project that owns the file. Deepest root wins so a nested
  // project claims its own files.
  if (deps.listProjectRoots) {
    const roots = [...(await deps.listProjectRoots())].sort(
      (left, right) => right.length - left.length,
    );
    for (const root of roots) {
      const relative = normalizePublicShareProjectFilePath(path, root);
      if (relative) return { projectId: toUrlProjectId(root), path: relative };
    }
    // No root contains the path as written, but one may contain the file it
    // names: `~/draft/x` where `~/draft` links to the registered folder.
    const file = isAbsolute(path)
      ? await realpath(path).catch(() => null)
      : null;
    const owner = file
      ? await findFileOwner(
          file,
          file,
          roots.map((root) => ({ id: toUrlProjectId(root), path: root })),
          projectRoot,
        )
      : null;
    if (owner?.relativePath)
      return { projectId: owner.projectId, path: owner.relativePath };
    return { error: "This file is outside every registered project" };
  }
  return { error: "Invalid file path" };
}

async function parseCreateRequest(
  deps: PublicFileShareRoutesDeps,
  value: unknown,
): Promise<{ request: CreatePublicFileShareRequest } | { error: string }> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "Request body must be an object" };
  }
  const body = value as Record<string, unknown>;
  const target = await parseFileTarget(deps, body.projectId, body.path);
  if ("error" in target) return target;
  if (body.title !== undefined && typeof body.title !== "string") {
    return { error: "title must be a string" };
  }
  return {
    request: {
      projectId: target.projectId,
      path: target.path,
      ...(body.title !== undefined ? { title: body.title } : {}),
    },
  };
}

function storageUnavailable(
  deps: PublicFileShareRoutesDeps,
): { error: string; retryable?: boolean; storageState?: string } | null {
  const readiness = deps.publicShareService.getReadiness();
  if (readiness.state === "ready") return null;
  return {
    error: readiness.error ?? `Public share store is ${readiness.state}`,
    retryable: readiness.state === "opening" || readiness.state === "migrating",
    storageState: readiness.state,
  };
}

function buildPublicFileShareUrl(
  secret: string,
  relayConfig: RelayConfigForPublicShare,
  yaClientBaseUrl: string,
  projectId: UrlProjectId,
  filePath: string,
): string {
  const url = new URL(buildPublicShareViewerUrl(secret, yaClientBaseUrl));
  url.pathname = `${url.pathname.replace(/\/$/, "")}/file`;
  url.searchParams.set("h", relayConfig.username);
  url.searchParams.set("projectId", projectId);
  url.searchParams.set("path", filePath);
  url.searchParams.set("standalone", "1");
  const relayUrl = normalizeRelayUrl(relayConfig.url);
  if (relayUrl !== DEFAULT_RELAY_URL) url.searchParams.set("r", relayUrl);
  url.hash = "v=2&target=file";
  return url.toString();
}

export function createPublicFileShareRoutes(
  deps: PublicFileShareRoutesDeps,
): Hono {
  const routes = new Hono();

  routes.get("/public-file-shares", async (c) => {
    const unavailable = storageUnavailable(deps);
    if (unavailable) {
      if (unavailable.retryable) c.header("Retry-After", "2");
      return c.json(unavailable, 503);
    }
    const target = await parseFileTarget(
      deps,
      c.req.query("projectId"),
      c.req.query("path"),
    );
    if ("error" in target) return c.json({ error: target.error }, 400);
    const response: PublicFileShareListResponse = {
      items: deps.publicShareService.getPublicFileShares(
        target.projectId,
        target.path,
      ),
    };
    return c.json(response);
  });

  routes.post("/public-file-shares", async (c) => {
    const unavailable = storageUnavailable(deps);
    if (unavailable) {
      if (unavailable.retryable) c.header("Retry-After", "2");
      return c.json(unavailable, 503);
    }
    let rawBody: unknown;
    try {
      rawBody = await c.req.json<unknown>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = await parseCreateRequest(deps, rawBody);
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);
    if (!(deps.getPublicSharesEnabled?.() ?? false)) {
      return c.json(
        {
          error:
            "Public Read-Only Share must be enabled in Advanced settings before creating links",
        },
        403,
      );
    }
    const relayConfig = deps.getRelayConfig?.() ?? null;
    if (!relayConfig?.url || !relayConfig.username) {
      return c.json(
        {
          error:
            "Remote relay must be configured before creating public share links",
        },
        400,
      );
    }
    if (!(deps.getRemoteAccessEnabled?.() ?? false)) {
      return c.json(
        {
          error:
            "Remote Access must be enabled before creating public share links",
        },
        400,
      );
    }
    if (!deps.fetchProjectFile) {
      return c.json({ error: "Project file access is unavailable" }, 503);
    }

    const body = parsed.request;
    const validation = await deps.fetchProjectFile(body.projectId, body.path, {
      raw: false,
    });
    if (!validation.ok) {
      await validation.body?.cancel();
      return c.json({ error: "File not found" }, 404);
    }
    await validation.body?.cancel();

    let yaClientBaseUrl: string;
    try {
      yaClientBaseUrl = resolveYaClientBaseUrl(
        deps.getYaClientBaseUrl?.(),
        deps.getPublicShareViewerBaseUrl?.(),
      );
    } catch (error) {
      return c.json(
        {
          error: error instanceof Error ? error.message : "Invalid YA URL",
        },
        400,
      );
    }

    const created = await deps.publicShareService.createFileShare({
      projectId: body.projectId,
      path: body.path,
      title: body.title,
      buildPublicUrl: (secret) =>
        buildPublicFileShareUrl(
          secret,
          relayConfig,
          yaClientBaseUrl,
          body.projectId,
          body.path,
        ),
    });
    const response: CreatePublicFileShareResponse = {
      url: created.record.url,
      shareId: created.record.shareId,
      createdAt: created.record.createdAt,
      secretBits: created.secretBits,
    };
    return c.json(response);
  });

  routes.delete("/public-file-shares/:shareId", async (c) => {
    const unavailable = storageUnavailable(deps);
    if (unavailable) return c.json(unavailable, 503);
    const response: RevokePublicShareResponse = {
      revoked: await deps.publicShareService.revokeFileShare(
        c.req.param("shareId"),
      ),
    };
    return c.json(response);
  });

  return routes;
}
