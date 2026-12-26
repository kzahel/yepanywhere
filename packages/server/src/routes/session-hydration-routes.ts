import { type UrlProjectId, isUrlProjectId } from "@yep-anywhere/shared";
import type { Context, Hono } from "hono";
import { actingUsername, principalFor } from "../auth/limitedLaunchPolicy.js";
import { isLimitedRequest } from "../auth/principal.js";
import { BoundedAdmission } from "../lib/boundedAdmission.js";
import { mergeSessionOverlayMessages } from "../sessions/recap-overlays.js";
import { savedCreationView } from "../sessions/session-creation-view.js";
import { sessionFileFolder } from "../sessions/session-file-folder.js";
import type { LoadedSession } from "../sessions/types.js";
import type { Message, Session } from "../supervisor/types.js";
import {
  LimitedJsonBodyError,
  readLimitedJsonObject,
} from "./limited-json-body.js";
import {
  mergeSessionDetailRecords,
  projectDurableSessionMessages,
  projectLiveSessionMessages,
  type SessionDetailProjectionContext,
} from "./session-detail-projection.js";
import type {
  SessionDetailRouteDeps,
  SessionDetailRouting,
} from "./session-detail-route-deps.js";
import {
  normalizeLoadedSession,
  type ProviderSessionLoader,
  savedSessionProvider,
  sessionStateReadOptions,
  withTaskListSnapshots,
} from "./session-detail-source.js";
import {
  DEFAULT_SESSION_DETAIL_TAIL_COMPACTIONS,
  selectSessionDetailWindow,
} from "./session-detail-window.js";
import { messageId } from "./session-message-id.js";

const MAX_HYDRATED_MESSAGES = 500;
const MAX_MESSAGE_ID_LENGTH = 512;
const MAX_BODY_BYTES = 512 * 1024;
/** Hydration requests this server searches transcripts for at the same time. */
const ADMISSION = { running: 2, waiting: 16, perOwner: 9 };
/**
 * What one request may search and copy. The newest page is searched whatever
 * its size; an older one only within what is left of each limit.
 */
export const HYDRATION_BUDGET = {
  pages: 32,
  rows: 50_000,
  /** Characters of the named messages, which are copied and rendered. */
  characters: 32 * 1024 * 1024,
};

/** Session POSTs that only read the retained transcript. */
export function isTranscriptReadPost(path: string): boolean {
  return (
    path.endsWith("/refresh-preview") || path.endsWith("/messages/hydrate")
  );
}

function parseMessageIds(body: Record<string, unknown>): string[] | string {
  const { messageIds } = body;
  if (!Array.isArray(messageIds) || messageIds.length === 0)
    return "messageIds must be a non-empty array";
  if (messageIds.length > MAX_HYDRATED_MESSAGES)
    return `messageIds may name at most ${MAX_HYDRATED_MESSAGES} messages`;
  if (
    !messageIds.every(
      (id): id is string =>
        typeof id === "string" &&
        id.length > 0 &&
        id.length <= MAX_MESSAGE_ID_LENGTH,
    )
  )
    return `Each message ID must be a string of 1 to ${MAX_MESSAGE_ID_LENGTH} characters`;
  return [...new Set(messageIds)];
}

/** The text in a message, counted only until it exceeds `limit`. */
function textLength(value: unknown, limit: number): number {
  if (typeof value === "string") return value.length;
  if (!value || typeof value !== "object") return 0;
  let length = 0;
  for (const item of Object.values(value)) {
    length += textLength(item, limit - length);
    if (length > limit) break;
  }
  return length;
}

interface HistoryRead {
  loaded: LoadedSession;
  session: Session;
}

interface HistoryPage {
  messages: Message[];
  loaded: LoadedSession;
  provider: Session["provider"];
  hasOlderMessages: boolean;
  isLatest: boolean;
  /** History starts on this page. */
  isOldest: boolean;
}

/**
 * The session's history from its newest page back, cut as session detail cuts
 * it. A reader that returned complete history is read once and cut in memory.
 */
async function* historyPages(
  read: (beforeMessageId: string | undefined) => Promise<HistoryRead | null>,
): AsyncGenerator<HistoryPage> {
  const cursors = new Set<string>();
  let current: HistoryRead | null = null;
  let beforeMessageId: string | undefined;
  for (;;) {
    if (!current || current.loaded.readWindow)
      current = await read(beforeMessageId);
    if (!current) return;
    const { session, paginationInfo } = selectSessionDetailWindow({
      session: current.session,
      loadedSession: current.loaded,
      afterMessageId: undefined,
      beforeMessageId,
      effectiveTailCompactions: DEFAULT_SESSION_DETAIL_TAIL_COMPACTIONS,
      tailFrom: undefined,
      requestedTailTurns: undefined,
      overlayCursor: undefined,
      providerAfterMessageId: undefined,
      incrementalAnchorFound: false,
    });
    const next = paginationInfo?.hasOlderMessages
      ? paginationInfo.truncatedBeforeMessageId
      : undefined;
    yield {
      messages: session.messages,
      loaded: current.loaded,
      provider: session.provider,
      hasOlderMessages: paginationInfo?.hasOlderMessages === true,
      isLatest: beforeMessageId === undefined,
      // An older page is empty when the cursor's message left the conversation
      // between two reads, which says nothing about the start of history.
      isOldest:
        !next && (beforeMessageId === undefined || session.messages.length > 0),
    };
    if (!next || cursors.has(next)) return;
    cursors.add(next);
    beforeMessageId = next;
  }
}

/**
 * `POST /projects/:projectId/sessions/:sessionId/messages/hydrate`: complete
 * copies of messages a `view=conversation` response carried without their
 * bodies. A read, resolved and authorized as session detail is, that changes
 * no session state (topics/conversation-view.md).
 */
export function registerSessionHydrationRoute(
  routes: Hono,
  deps: SessionDetailRouteDeps,
  routing: SessionDetailRouting,
  loadProviderSession: ProviderSessionLoader,
): void {
  const admission = new BoundedAdmission(ADMISSION);
  /** Everything that reads provider history, once a slot is held. */
  const hydrate = async (
    c: Context,
    projectId: UrlProjectId,
    sessionId: string,
    messageIds: string[],
    signal: AbortSignal,
  ): Promise<Response> => {
    const redirectTo = (canonicalProjectId: UrlProjectId) =>
      c.redirect(
        routing.buildSessionProjectRedirectPath(
          canonicalProjectId,
          sessionId,
          "/messages/hydrate",
          c.req.url,
        ),
        307,
      );
    const resolved = await routing.resolveSessionProjectRouting(
      projectId,
      sessionId,
    );
    // Closing readers make a session look absent, which it is not.
    signal.throwIfAborted();
    if ("redirectProjectId" in resolved)
      return redirectTo(resolved.redirectProjectId);
    if ("error" in resolved)
      return c.json({ error: resolved.error }, resolved.status);

    const service = deps.sessionMetadataService;
    const { identityLookup, transcriptProject, transcriptProjectId } = resolved;
    const process = deps.supervisor.getProcessForSession(sessionId);
    const savedProvider = savedSessionProvider(
      service,
      sessionId,
      identityLookup,
    );
    const missing = new Set(messageIds);
    const answer = (messages: Message[], searchLimitReached = false) => {
      signal.throwIfAborted();
      return c.json({
        messages,
        missingIds: messageIds.filter((id) => missing.has(id)),
        ...(searchLimitReached ? { searchLimitReached } : {}),
      });
    };
    // Session detail shows a created session without a transcript as empty.
    if (
      identityLookup.kind === "stored" &&
      !identityLookup.identity.native &&
      savedCreationView(
        service,
        identityLookup.identity,
        resolved.workingProjectId,
        deps.signal,
      )
    )
      return answer([]);

    const fileFolder = sessionFileFolder(
      service,
      service?.getMetadata(sessionId),
      resolved,
      principalFor(c),
    );
    const contextFor = (
      provider: Session["provider"],
    ): SessionDetailProjectionContext => ({
      provider,
      sessionId,
      listedProjectId: resolved.workingProjectId,
      ...fileFolder,
      publicShare: false,
      turnSenders: {
        sessionId,
        service,
        principal: principalFor(c),
        publicShare: false,
      },
      toolResultMediaStore: deps.toolResultMediaStore,
      resolveAbsoluteFilePaths: isLimitedRequest(c)
        ? undefined
        : deps.resolveAbsoluteFilePaths,
      signal,
    });
    const recaps = service?.getRecapMessages?.(sessionId) ?? [];
    const doneMessages = service?.getSyntheticDoneMessages?.(sessionId) ?? [];
    const localCommandMessages =
      service?.getLocalCommandMessages?.(sessionId) ?? [];
    const interruptSources = service?.getMetadata(sessionId)?.interruptSources;
    let characters = HYDRATION_BUDGET.characters;
    const mayCopy = (messages: readonly Message[]): boolean => {
      for (const message of messages)
        if (missing.has(messageId(message) ?? ""))
          characters -= textLength(message, characters);
      return characters >= 0;
    };
    const take = (messages: readonly Message[]): Message[] => {
      const taken = messages.filter((message) =>
        missing.has(messageId(message) ?? ""),
      );
      for (const message of taken) missing.delete(messageId(message)!);
      return taken;
    };

    const stateOptions = sessionStateReadOptions(
      sessionId,
      process,
      deps.supervisor.wasEverOwned(sessionId),
      service,
    );
    const pages = historyPages(async (beforeMessageId) => {
      const { session: loaded } = await loadProviderSession(
        transcriptProject,
        sessionId,
        transcriptProjectId,
        savedProvider ?? process?.provider,
        undefined,
        {
          ...stateOptions,
          tailCompactions: DEFAULT_SESSION_DETAIL_TAIL_COMPACTIONS,
          ...(beforeMessageId ? { beforeMessageId } : {}),
        },
        identityLookup,
      );
      signal.throwIfAborted();
      if (!loaded) return null;
      const session = normalizeLoadedSession(
        loaded,
        sessionId,
        service,
        savedProvider ?? process?.provider,
      );
      return { loaded, session: withTaskListSnapshots(session, loaded) };
    });

    const found: Message[][] = [];
    let hasTranscript = false;
    let searchedPages = 0;
    let searchedRows = 0;
    let searchedAll = false;
    for await (const page of pages) {
      hasTranscript = true;
      searchedRows += page.messages.length;
      if (!page.isLatest && searchedRows > HYDRATION_BUDGET.rows) break;
      if (!mayCopy(page.messages)) break;
      const { messages } = await projectDurableSessionMessages(
        page.messages,
        contextFor(page.provider),
        missing,
      );
      const merged = mergeSessionDetailRecords(messages, {
        localCommandMessages,
        interruptSources,
        hasOlderMessages:
          page.hasOlderMessages ||
          page.loaded.readWindow?.omittedPrefix === true,
        hasNewerMessages: !page.isLatest,
      });
      found.push(
        take(
          page.isLatest
            ? mergeSessionOverlayMessages(merged, recaps, doneMessages)
            : merged,
        ),
      );
      signal.throwIfAborted();
      searchedAll = page.isOldest;
      searchedPages += 1;
      if (
        missing.size === 0 ||
        searchedPages >= HYDRATION_BUDGET.pages ||
        searchedRows >= HYDRATION_BUDGET.rows
      )
        break;
    }
    if (hasTranscript)
      return answer(found.reverse().flat(), missing.size > 0 && !searchedAll);

    if (process) {
      const history = process.getMessageHistory();
      if (!mayCopy(history as Message[])) return answer([], true);
      const { messages } = await projectLiveSessionMessages(
        history,
        contextFor(process.provider),
        missing,
      );
      return answer(
        take(
          mergeSessionOverlayMessages(
            messages,
            recaps,
            doneMessages,
            localCommandMessages,
          ),
        ),
      );
    }
    if (identityLookup.kind === "stored") return answer([]);
    const canonicalProjectId = await routing.getGrokNativeProjectId(
      sessionId,
      projectId,
    );
    signal.throwIfAborted();
    return canonicalProjectId
      ? redirectTo(canonicalProjectId)
      : c.json({ error: "Session not found" }, 404);
  };

  routes.post(
    "/projects/:projectId/sessions/:sessionId/messages/hydrate",
    async (c) => {
      const projectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");
      if (!isUrlProjectId(projectId))
        return c.json({ error: "Invalid project ID format" }, 400);
      let messageIds: string[] | string;
      try {
        messageIds = parseMessageIds(
          await readLimitedJsonObject(c.req.raw, MAX_BODY_BYTES),
        );
      } catch (error) {
        if (!(error instanceof LimitedJsonBodyError)) throw error;
        return error.failure === "too-large"
          ? c.json({ error: "Request body is too large" }, 413)
          : c.json({ error: "Request body must be a JSON object" }, 400);
      }
      if (typeof messageIds === "string")
        return c.json({ error: messageIds }, 400);

      // Queued and started work ends with its client, and with the readers.
      const signal = deps.signal
        ? AbortSignal.any([c.req.raw.signal, deps.signal])
        : c.req.raw.signal;
      const ended = () =>
        c.req.raw.signal.aborted
          ? new Response(null, { status: 499 })
          : c.json({ error: "Server is restarting" }, 503);
      const slot = await admission.acquire(actingUsername(c) ?? "", signal);
      if (slot === "aborted") return ended();
      if (slot === "full")
        return c.json(
          { error: "Too many messages are being loaded; retry shortly" },
          429,
        );
      try {
        signal.throwIfAborted();
        return await hydrate(c, projectId, sessionId, messageIds, signal);
      } catch (error) {
        if (signal.aborted) return ended();
        throw error;
      } finally {
        slot();
      }
    },
  );
}
