import {
  DEFAULT_RELAY_URL,
  PUBLIC_SHARE_INITIAL_PROMPT_MAX_LENGTH,
  PUBLIC_SHARE_LIVE_SESSION_CHUNKS_CAPABILITY,
  PUBLIC_SHARE_SESSION_CHUNKS_CAPABILITY,
  type AppSession,
  type CreatePublicSessionShareRequest,
  type CreatePublicSessionShareResponse,
  type FreezePublicSessionLiveSharesResponse,
  type PublicSessionShareResponse,
  type PublicSessionShareSessionStatusResponse,
  type PublicSessionShareViewerActionResponse,
  type RevokePublicSessionSharesResponse,
  type UrlProjectId,
  isUrlProjectId,
  normalizeRelayUrl,
} from "@yep-anywhere/shared";
import type { Context } from "hono";
import { Hono } from "hono";
import { decodeProjectId, getProjectName } from "../projects/paths.js";
import { tryClaimProjectPathIndex } from "../projects/projectPathIndex.js";
import type { RelayClientStatus } from "../services/RelayClientService.js";
import {
  PublicShareCaptureError,
  PublicShareChunkCursorError,
  type PublicShareCapture,
  type PublicShareService,
} from "../services/PublicShareService.js";
import { augmentProjectPathLinksInMessage } from "../augments/finalized-message-augmenter.js";
import { augmentTextBlocks } from "../augments/markdown-augments.js";
import { augmentEditToolUses } from "../sessions/persisted-augments.js";
import type { Message } from "../supervisor/types.js";
import {
  loadLivePublicShareResponse,
  notFound,
  publicShareStoreUnavailable,
  selectedRepresentationUnavailable,
  type PublicSharePublicRoutesDeps,
  type PublicShareRoutesDeps,
  type RelayConfigForPublicShare,
} from "./public-share-access.js";
import {
  legacyPublicShareResponseStream,
  serializeLegacyJsonValue,
  serializeLegacyPublicShareResponse,
} from "./public-share-json-stream.js";
import {
  buildDirectPublicSharePresentation,
  extendPublicSharePresentationFromProjectRoot,
  servePublicShareProjectFile,
} from "./public-share-project-files.js";
import {
  buildPublicShareViewerUrl,
  getDefaultPublicShareViewerBaseUrl,
  getDefaultYaClientBaseUrl,
  resolvePublicShareViewerBaseUrl,
  resolveYaClientBaseUrl,
} from "../utils/publicShareViewerUrl.js";

function getPublicShareReadiness(deps: PublicSharePublicRoutesDeps): {
  enabled: boolean;
  relayConfig: RelayConfigForPublicShare | null;
  configured: boolean;
  remoteAccessEnabled: boolean;
  relayStatus: RelayClientStatus | null;
  canCreate: boolean;
} {
  const enabled = deps.getPublicSharesEnabled?.() ?? false;
  const relayConfig = deps.getRelayConfig?.() ?? null;
  const configured = !!relayConfig?.url && !!relayConfig.username;
  const remoteAccessEnabled = deps.getRemoteAccessEnabled?.() ?? false;
  const relayStatus = deps.getRelayStatus?.() ?? null;
  const storageReady = deps.publicShareService.getReadiness().state === "ready";
  return {
    enabled,
    relayConfig,
    configured,
    remoteAccessEnabled,
    relayStatus,
    canCreate: enabled && configured && remoteAccessEnabled && storageReady,
  };
}

/**
 * Render share transcript markdown with the same project-file links the
 * authenticated session shows.
 *
 * The share serves the project files its session mentions, so a path the
 * session names is a path the viewer may open. Only in-project paths the
 * server confirms exist become links: no absolute-path resolver is supplied,
 * which is what keeps files outside the project root plain text.
 */
async function augmentPublicShareMessages(
  messages: Message[],
  projectId: UrlProjectId,
): Promise<void> {
  let projectPath: string;
  try {
    projectPath = decodeProjectId(projectId);
  } catch {
    await Promise.all([
      augmentTextBlocks(messages),
      augmentEditToolUses(messages),
    ]);
    return;
  }

  const pathIndex = await tryClaimProjectPathIndex(projectPath);
  const safeMarkdownOptions = {
    projectFileLinks: {
      projectId,
      projectPath,
      publicShare: true,
      ...(pathIndex ? { index: pathIndex } : {}),
    },
  };
  try {
    await Promise.all([
      augmentTextBlocks(messages, safeMarkdownOptions),
      augmentEditToolUses(messages),
      // Command text, string tool results, and user turns carry their path
      // targets as data rather than markup; the share client turns those into
      // the same share file links.
      ...messages.map((message) =>
        augmentProjectPathLinksInMessage(
          message as unknown as Record<string, unknown>,
          safeMarkdownOptions,
        ).catch(() => {
          // Path links are advisory; a frozen or unreadable message must not
          // fail the share response that carries it.
        }),
      ),
    ]);
  } finally {
    pathIndex?.release();
  }
}

function buildPublicShareUrl(
  secret: string,
  relayConfig: RelayConfigForPublicShare,
  yaClientBaseUrl: string,
): string {
  const url = new URL(buildPublicShareViewerUrl(secret, yaClientBaseUrl));
  const relayUrl = normalizeRelayUrl(relayConfig.url);
  url.searchParams.set("h", relayConfig.username);
  if (relayUrl !== DEFAULT_RELAY_URL) {
    url.searchParams.set("r", relayUrl);
  }
  url.hash = "v=2";
  return url.toString();
}

function contentToPlainText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => {
      if (!block || typeof block !== "object") {
        return "";
      }
      const value = block as {
        content?: unknown;
        text?: unknown;
        type?: unknown;
      };
      if (value.type === "text" && typeof value.text === "string") {
        return value.text;
      }
      if (typeof value.content === "string") {
        return value.content;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function normalizePromptPreview(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const normalized = trimmed.replace(/\s+/g, " ");
  return normalized.length > PUBLIC_SHARE_INITIAL_PROMPT_MAX_LENGTH
    ? `${normalized
        .slice(0, PUBLIC_SHARE_INITIAL_PROMPT_MAX_LENGTH - 3)
        .trimEnd()}...`
    : normalized;
}

function parseCreatePublicSessionShareRequest(
  value: unknown,
): { request: CreatePublicSessionShareRequest } | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "Request body must be an object" };
  }
  const body = value as Record<string, unknown>;
  if (typeof body.projectId !== "string" || !isUrlProjectId(body.projectId)) {
    return { error: "Invalid project ID format" };
  }
  if (typeof body.sessionId !== "string" || !body.sessionId) {
    return { error: "sessionId is required" };
  }
  if (body.mode !== "frozen" && body.mode !== "live") {
    return { error: "mode must be frozen or live" };
  }
  if (body.title !== undefined && typeof body.title !== "string") {
    return { error: "title must be a string" };
  }
  if (
    body.initialPrompt !== undefined &&
    typeof body.initialPrompt !== "string"
  ) {
    return { error: "initialPrompt must be a string" };
  }
  return {
    request: {
      projectId: body.projectId,
      sessionId: body.sessionId,
      mode: body.mode,
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.initialPrompt !== undefined
        ? { initialPrompt: body.initialPrompt }
        : {}),
    },
  };
}

function getInitialPromptPreview(session: AppSession): string | null {
  for (const message of session.messages) {
    if ((message as { type?: unknown }).type !== "user") {
      continue;
    }
    const content =
      contentToPlainText((message as { content?: unknown }).content) ||
      contentToPlainText(
        (message as { message?: { content?: unknown } }).message?.content,
      );
    const preview = normalizePromptPreview(content);
    if (preview) {
      return preview;
    }
  }
  return null;
}

/** The live session exactly as the one-response live route presents it. */
async function loadLivePublicShareSessionJson(
  deps: PublicSharePublicRoutesDeps,
  record: NonNullable<ReturnType<PublicShareService["getRecordBySecret"]>>,
): Promise<AsyncIterable<Uint8Array> | null> {
  const response = await loadLivePublicShareResponse(deps, record);
  if (!response) return null;
  await augmentPublicShareMessages(
    response.session.messages as Message[],
    record.source.projectId,
  );
  return serializeLegacyJsonValue(response.session);
}

function streamMaterializedPublicShareResponse(
  response: PublicSessionShareResponse,
): Response {
  return new Response(
    legacyPublicShareResponseStream(
      serializeLegacyPublicShareResponse(
        response.share,
        serializeLegacyJsonValue(response.session),
      ),
    ),
    {
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=UTF-8",
      },
    },
  );
}

async function streamFrozenPublicShareResponse(
  deps: PublicSharePublicRoutesDeps,
  record: NonNullable<ReturnType<PublicShareService["getRecordBySecret"]>>,
  options: { rawWire: boolean; viewerId?: string },
): Promise<Response | null> {
  const frozen = await deps.publicShareService.getFrozenSessionJsonChunks(
    record,
    options.viewerId,
  );
  if (!frozen) return null;
  const share = {
    mode: "frozen" as const,
    title: record.title,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    capturedAt: frozen.capturedAt,
    linkedFileMode: frozen.linkedFileMode,
    activeViewerCount: deps.publicShareService.getActiveViewerCount(record),
    source: record.source,
  };
  const body = legacyPublicShareResponseStream(
    serializeLegacyPublicShareResponse(share, frozen.chunks),
  );
  return new Response(body, {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": options.rawWire
        ? "application/x-yep-public-share+json; charset=utf-8"
        : "application/json; charset=UTF-8",
    },
  });
}

function getSessionParams(
  c: Context,
): { projectId: UrlProjectId; sessionId: string } | { error: Response } {
  const projectId = c.req.param("projectId");
  const sessionId = c.req.param("sessionId");
  if (typeof projectId !== "string" || !isUrlProjectId(projectId)) {
    return { error: c.json({ error: "Invalid project ID format" }, 400) };
  }
  if (!sessionId || typeof sessionId !== "string") {
    return { error: c.json({ error: "sessionId is required" }, 400) };
  }
  return { projectId, sessionId };
}

export async function captureCompletePublicShare(
  deps: Pick<
    PublicShareRoutesDeps,
    "loadCompleteSession" | "publicShareService" | "dataDir"
  >,
  projectId: UrlProjectId,
  sessionId: string,
): Promise<PublicShareCapture | null> {
  const capture = await deps.publicShareService.captureCompleteSession(
    async () => {
      const session = await deps.loadCompleteSession(projectId, sessionId);
      if (session) {
        await augmentPublicShareMessages(
          session.messages as Message[],
          projectId,
        );
      }
      return session;
    },
  );
  if (!capture) return null;

  const projectRoot = decodeProjectId(projectId);
  const presentation = buildDirectPublicSharePresentation(
    capture.snapshot,
    projectRoot,
    projectId,
    deps.dataDir,
  );
  return {
    ...capture,
    projectRoot,
    presentation,
    derivePresentationFromProjectRoot: (capturedProjectRoot, captureFile) =>
      extendPublicSharePresentationFromProjectRoot(
        presentation,
        capturedProjectRoot,
        projectId,
        projectRoot,
        captureFile,
      ),
  };
}

function publicShareCaptureErrorResponse(
  c: Context,
  error: unknown,
): Response | never {
  if (error instanceof PublicShareCaptureError) {
    return c.json({ error: error.message, retryable: true }, 409);
  }
  throw error;
}

export function createPublicShareRoutes(deps: PublicShareRoutesDeps): Hono {
  const app = new Hono();

  app.get("/status", (c) => {
    const readiness = getPublicShareReadiness(deps);
    const storage = deps.publicShareService.getReadiness();
    let yaClientBaseUrl: string | null = null;
    let viewerBaseUrl: string | null = null;
    let yaClientBaseUrlError: string | undefined;
    try {
      yaClientBaseUrl = resolveYaClientBaseUrl(
        deps.getYaClientBaseUrl?.(),
        deps.getPublicShareViewerBaseUrl?.(),
      );
      viewerBaseUrl = resolvePublicShareViewerBaseUrl(yaClientBaseUrl);
    } catch (error) {
      yaClientBaseUrlError =
        error instanceof Error ? error.message : "Invalid YA URL";
    }
    return c.json({
      enabled: readiness.enabled,
      configured: readiness.configured,
      requiresRelay: true,
      remoteAccessEnabled: readiness.remoteAccessEnabled,
      relayStatus: readiness.relayStatus,
      relayUrl: readiness.relayConfig?.url ?? null,
      relayUsername: readiness.relayConfig?.username ?? null,
      canCreate: readiness.canCreate,
      storageState: readiness.enabled ? storage.state : "disabled",
      storageError: storage.error,
      totalValidLinks:
        storage.state === "ready"
          ? deps.publicShareService.getValidShareCount()
          : null,
      yaClientBaseUrl,
      defaultYaClientBaseUrl: getDefaultYaClientBaseUrl(),
      viewerBaseUrl,
      defaultViewerBaseUrl: getDefaultPublicShareViewerBaseUrl(),
      ...(yaClientBaseUrlError
        ? {
            yaClientBaseUrlError,
            viewerBaseUrlError: yaClientBaseUrlError,
          }
        : {}),
    });
  });

  app.get("/sessions/:projectId/:sessionId", async (c) => {
    const unavailable = publicShareStoreUnavailable(c, deps);
    if (unavailable) return unavailable;
    const params = getSessionParams(c);
    if ("error" in params) return params.error;
    const sessionUpdatedAt = deps.loadSessionUpdatedAt
      ? await deps.loadSessionUpdatedAt(params.projectId, params.sessionId)
      : (await deps.loadSession(params.projectId, params.sessionId))?.updatedAt;
    const response: PublicSessionShareSessionStatusResponse =
      deps.publicShareService.getSessionShareStatus(
        params.projectId,
        params.sessionId,
        { sessionUpdatedAt },
      );
    return c.json(response);
  });

  app.delete("/sessions/:projectId/:sessionId", async (c) => {
    const unavailable = publicShareStoreUnavailable(c, deps);
    if (unavailable) return unavailable;
    const params = getSessionParams(c);
    if ("error" in params) return params.error;
    const response: RevokePublicSessionSharesResponse =
      await deps.publicShareService.revokeSessionShares(
        params.projectId,
        params.sessionId,
      );
    return c.json(response);
  });

  app.post("/sessions/:projectId/:sessionId/freeze-live", async (c) => {
    const unavailable = publicShareStoreUnavailable(c, deps);
    if (unavailable) return unavailable;
    const params = getSessionParams(c);
    if ("error" in params) return params.error;
    try {
      const capture = await captureCompletePublicShare(
        deps,
        params.projectId,
        params.sessionId,
      );
      if (!capture) {
        return c.json({ error: "Session not found" }, 404);
      }
      const response: FreezePublicSessionLiveSharesResponse =
        await deps.publicShareService.freezeSessionLiveShares(
          params.projectId,
          params.sessionId,
          capture,
        );
      return c.json(response);
    } catch (error) {
      return publicShareCaptureErrorResponse(c, error);
    }
  });

  app.post(
    "/sessions/:projectId/:sessionId/viewers/:viewerId/freeze",
    async (c) => {
      const unavailable = publicShareStoreUnavailable(c, deps);
      if (unavailable) return unavailable;
      const params = getSessionParams(c);
      if ("error" in params) return params.error;
      const viewerId = c.req.param("viewerId");
      if (
        !deps.publicShareService.canFreezeSessionViewerToken(
          params.projectId,
          params.sessionId,
          viewerId,
        )
      ) {
        return c.json(
          deps.publicShareService.getSessionViewerFreezeStatus(
            params.projectId,
            params.sessionId,
            viewerId,
          ),
        );
      }
      try {
        const capture = await captureCompletePublicShare(
          deps,
          params.projectId,
          params.sessionId,
        );
        if (!capture) {
          return c.json({ error: "Session not found" }, 404);
        }
        const response: PublicSessionShareViewerActionResponse =
          await deps.publicShareService.freezeSessionViewerToken(
            params.projectId,
            params.sessionId,
            viewerId,
            capture,
          );
        return c.json(response);
      } catch (error) {
        return publicShareCaptureErrorResponse(c, error);
      }
    },
  );

  app.delete("/sessions/:projectId/:sessionId/viewers/:viewerId", async (c) => {
    const unavailable = publicShareStoreUnavailable(c, deps);
    if (unavailable) return unavailable;
    const params = getSessionParams(c);
    if ("error" in params) return params.error;
    const viewerId = c.req.param("viewerId");
    const response: PublicSessionShareViewerActionResponse =
      await deps.publicShareService.disconnectSessionViewerToken(
        params.projectId,
        params.sessionId,
        viewerId,
      );
    return c.json(response);
  });

  app.post("/", async (c) => {
    const unavailable = publicShareStoreUnavailable(c, deps);
    if (unavailable) return unavailable;
    let rawBody: unknown;
    try {
      rawBody = await c.req.json<unknown>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsedBody = parseCreatePublicSessionShareRequest(rawBody);
    if ("error" in parsedBody) {
      return c.json({ error: parsedBody.error }, 400);
    }
    const body = parsedBody.request;
    const readiness = getPublicShareReadiness(deps);
    if (!readiness.enabled) {
      return c.json(
        {
          error:
            "Public Read-Only Share must be enabled in Advanced settings before creating links",
        },
        403,
      );
    }

    const relayConfig = readiness.relayConfig;
    if (!relayConfig?.url || !relayConfig.username) {
      return c.json(
        {
          error:
            "Remote relay must be configured before creating public share links",
        },
        400,
      );
    }
    if (!readiness.remoteAccessEnabled) {
      return c.json(
        {
          error:
            "Remote Access must be enabled before creating public share links",
        },
        400,
      );
    }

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

    let capture: PublicShareCapture | null = null;
    let sessionSummary: Pick<
      AppSession,
      | "customTitle"
      | "fullTitle"
      | "initialPrompt"
      | "provider"
      | "title"
      | "updatedAt"
    > | null = null;
    if (body.mode === "frozen") {
      try {
        capture = await captureCompletePublicShare(
          deps,
          body.projectId,
          body.sessionId,
        );
      } catch (error) {
        return publicShareCaptureErrorResponse(c, error);
      }
      sessionSummary = capture?.snapshot ?? null;
    } else if (deps.loadSessionSummary) {
      sessionSummary = await deps.loadSessionSummary(
        body.projectId,
        body.sessionId,
      );
    } else {
      sessionSummary = await deps.loadSession(body.projectId, body.sessionId);
    }
    if (!sessionSummary) {
      return c.json({ error: "Session not found" }, 404);
    }

    const title =
      body.title ?? sessionSummary.customTitle ?? sessionSummary.title;
    const projectRoot = decodeProjectId(body.projectId);
    const projectName = (deps.projectDisplayName ?? getProjectName)(
      projectRoot,
    );
    const initialPrompt =
      normalizePromptPreview(sessionSummary.initialPrompt ?? "") ??
      (capture ? getInitialPromptPreview(capture.snapshot) : null) ??
      normalizePromptPreview(sessionSummary.fullTitle ?? "") ??
      normalizePromptPreview(body.initialPrompt ?? "");
    const secretUrl = (secret: string) =>
      buildPublicShareUrl(secret, relayConfig, yaClientBaseUrl);
    let created: Awaited<ReturnType<PublicShareService["createShare"]>>;
    try {
      created = await deps.publicShareService.createShare({
        mode: body.mode,
        title,
        initialPrompt,
        source: {
          projectId: body.projectId,
          sessionId: body.sessionId,
          projectName,
          provider: sessionSummary.provider,
        },
        buildPublicUrl: secretUrl,
        ...(capture ? { capture } : {}),
      });
    } catch (error) {
      return publicShareCaptureErrorResponse(c, error);
    }
    const { secret, secretBits, record } = created;

    const response: CreatePublicSessionShareResponse = {
      url: record.publicUrl ?? secretUrl(secret),
      shareId: record.shareId,
      mode: record.mode,
      createdAt: record.createdAt,
      secretBits,
      linkedFileMode: record.linkedFileMode,
    };
    return c.json(response);
  });

  return app;
}

export function createPublicSharePublicRoutes(
  deps: PublicSharePublicRoutesDeps,
): Hono {
  const app = new Hono();

  app.get("/:secret/metadata", async (c) => {
    if (!(deps.getPublicSharesEnabled?.() ?? false)) return notFound(c);
    const unavailable = publicShareStoreUnavailable(c, deps);
    if (unavailable) return unavailable;
    const record = deps.publicShareService.getRecordBySecret(
      c.req.param("secret"),
    );
    if (!record) return notFound(c);
    const viewerId = c.req.query("viewerId");
    if (
      viewerId &&
      deps.publicShareService.isViewerDisconnected(record, viewerId)
    ) {
      return notFound(c);
    }

    const metadata = deps.publicShareService.getPublicMetadata(
      record,
      viewerId,
    );
    const representationAvailable =
      deps.publicShareService.getSelectedRepresentationAvailability(
        record,
        viewerId,
      ) === "available";
    if (representationAvailable && metadata.mode === "live") {
      const sessionChunks = viewerId
        ? await deps.publicShareService.prepareLiveSessionChunks(
            record,
            viewerId,
            () => loadLivePublicShareSessionJson(deps, record),
          )
        : null;
      if (sessionChunks) {
        metadata.capabilities = [PUBLIC_SHARE_LIVE_SESSION_CHUNKS_CAPABILITY];
        metadata.sessionChunks = sessionChunks;
      }
    } else if (representationAvailable) {
      const sessionChunks =
        await deps.publicShareService.getFrozenSessionChunksMetadata(
          record,
          viewerId,
        );
      if (sessionChunks) {
        metadata.capabilities = [PUBLIC_SHARE_SESSION_CHUNKS_CAPABILITY];
        metadata.sessionChunks = sessionChunks;
      }
    }
    c.header("Cache-Control", "no-store");
    return c.json(metadata);
  });

  app.get("/:secret/session-chunks", async (c) => {
    if (!(deps.getPublicSharesEnabled?.() ?? false)) return notFound(c);
    const unavailable = publicShareStoreUnavailable(c, deps);
    if (unavailable) return unavailable;
    const record = deps.publicShareService.getRecordBySecret(
      c.req.param("secret"),
    );
    if (!record) return notFound(c);
    const viewerId = c.req.query("viewerId");
    const representationUnavailable = selectedRepresentationUnavailable(
      c,
      deps,
      record,
      viewerId,
    );
    if (representationUnavailable) return representationUnavailable;
    if (
      viewerId &&
      deps.publicShareService.isViewerDisconnected(record, viewerId)
    ) {
      return notFound(c);
    }

    const live =
      record.mode === "live" &&
      !(
        viewerId && deps.publicShareService.hasViewerSnapshot(record, viewerId)
      );
    let chunk: Awaited<ReturnType<PublicShareService["getFrozenSessionChunk"]>>;
    try {
      if (live) {
        chunk = viewerId
          ? deps.publicShareService.getLiveSessionChunk(
              record,
              viewerId,
              c.req.query("cursor"),
            )
          : null;
        if (!chunk) {
          return c.json(
            {
              error:
                "This live share transfer expired; reload the share to start again",
              retryable: true,
            },
            409,
          );
        }
      } else {
        chunk = await deps.publicShareService.getFrozenSessionChunk(
          record,
          viewerId,
          c.req.query("cursor"),
        );
      }
    } catch (error) {
      if (error instanceof PublicShareChunkCursorError) {
        return c.json(
          {
            error: error.message,
            retryable: false,
          },
          409,
        );
      }
      throw error;
    }
    if (!chunk) {
      return c.json(
        {
          error:
            "Bounded frozen share transfer is unavailable for this revision; update or recreate the public share",
          retryable: false,
          updateRequired: true,
        },
        409,
      );
    }
    if (!c.req.query("cursor") && viewerId) {
      deps.publicShareService.recordViewerHeartbeat(record, viewerId);
    }

    const headers = new Headers({
      "Cache-Control": "no-store",
      "Content-Type": "application/octet-stream",
      "X-Yep-Public-Share-Chunk-Index": String(chunk.index),
      "X-Yep-Public-Share-Chunk-Offset": String(chunk.offset),
      "X-Yep-Public-Share-Compressed-Bytes": String(
        chunk.metadata.compressedBytes,
      ),
      "X-Yep-Public-Share-Final": chunk.final ? "true" : "false",
      "X-Yep-Public-Share-Integrity": chunk.metadata.integrityWitness,
      "X-Yep-Public-Share-Next-Offset": String(chunk.nextOffset),
      "X-Yep-Public-Share-Revision": chunk.metadata.revisionId,
    });
    if (chunk.cursor) {
      headers.set("X-Yep-Public-Share-Next-Cursor", chunk.cursor);
    }
    return new Response(Uint8Array.from(chunk.bytes).buffer, { headers });
  });

  app.get("/:secret/files/raw", (c) =>
    servePublicShareProjectFile(c, deps, { raw: true }),
  );

  app.get("/:secret/files", (c) =>
    servePublicShareProjectFile(c, deps, { raw: false }),
  );

  app.get("/:secret", async (c) => {
    if (!(deps.getPublicSharesEnabled?.() ?? false)) {
      return notFound(c);
    }
    const unavailable = publicShareStoreUnavailable(c, deps);
    if (unavailable) return unavailable;
    const secret = c.req.param("secret");
    const viewerId = c.req.query("viewerId");
    const afterMessageId = c.req.query("afterMessageId");
    const record = deps.publicShareService.getRecordBySecret(secret);
    if (!record) {
      return notFound(c);
    }
    const representationUnavailable = selectedRepresentationUnavailable(
      c,
      deps,
      record,
      viewerId,
    );
    if (representationUnavailable) return representationUnavailable;
    if (
      viewerId &&
      deps.publicShareService.isViewerDisconnected(record, viewerId)
    ) {
      return notFound(c);
    }

    if (
      record.mode === "frozen" ||
      (viewerId && deps.publicShareService.hasViewerSnapshot(record, viewerId))
    ) {
      const response = await streamFrozenPublicShareResponse(deps, record, {
        rawWire: c.req.query("wire") === "raw-json",
        ...(viewerId ? { viewerId } : {}),
      });
      if (!response) return notFound(c);
      if (viewerId) {
        deps.publicShareService.recordViewerHeartbeat(record, viewerId);
      }
      return response;
    }

    let response: PublicSessionShareResponse | null;
    if (viewerId) {
      response = await deps.publicShareService.getViewerSnapshotResponse(
        record,
        viewerId,
      );
    } else {
      response = null;
    }

    if (!response) {
      const session = await deps.loadSession(
        record.source.projectId,
        record.source.sessionId,
        { afterMessageId },
      );
      response = session
        ? deps.publicShareService.buildLiveResponse(record, session)
        : null;
    }

    if (!response) {
      return notFound(c);
    }

    await augmentPublicShareMessages(
      response.session.messages as Message[],
      record.source.projectId,
    );
    response.share.activeViewerCount = viewerId
      ? deps.publicShareService.recordViewerHeartbeat(record, viewerId)
      : deps.publicShareService.getActiveViewerCount(record);

    return streamMaterializedPublicShareResponse(response);
  });

  return app;
}
