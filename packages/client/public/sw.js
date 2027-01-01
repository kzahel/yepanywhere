/**
 * Service Worker for Push Notifications
 *
 * Handles:
 * - push: Receives push events and shows notifications
 * - notificationclick: Handles user clicking on notifications
 * - message: Receives settings updates from main thread
 *
 * Payload types (from server):
 * - pending-input: Session needs approval or user question
 * - session-halted: Session stopped working
 * - project-inactive: Project has no remaining active/background work
 * - ya-inactive: All YA-managed work is inactive
 * - dismiss: Close notification on other devices
 * - test: Test notification
 */

// Version constant for controlled updates
// Increment this when making intentional SW changes
// Browsers reinstall SW only when file content changes
const SW_VERSION = "1.0.14";
void SW_VERSION;
const FRONTEND_RELOAD_QUERY_PARAM = "__ya_reload";
const NAV_SHELL_CACHE_PREFIX = "ya-nav-shell-";
const NAV_SHELL_CACHE_VERSION = "v1";
const NAV_SHELL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_APP_SHELL_BYTES = 256 * 1024;
const NAVIGATION_TIMEOUT_MS = 3500;
const CACHE_LOOKUP_TIMEOUT_MS = 300;
const MIN_RETRY_BUDGET_MS = 500;
const APP_SHELL_META_RE =
  /<meta\s+name=["']ya-app-shell["']\s+content=["']([0-9a-f]{8,64})["']/i;
const INCOMING_SHARE_QUERY_PARAM = "__ya_share";
const INCOMING_SHARE_DB_NAME = "ya-incoming-shares";
const INCOMING_SHARE_STORE_NAME = "shares";
const INCOMING_SHARE_DB_VERSION = 1;
const INCOMING_SHARE_TTL_MS = 60 * 60 * 1000;
const MAX_PENDING_INCOMING_SHARES = 4;
const MAX_INCOMING_SHARE_FILES = 8;
const MAX_INCOMING_SHARE_TOTAL_BYTES = 64 * 1024 * 1024;

// Resolve asset URLs relative to SW scope (handles /remote/ deployment)
function assetUrl(path) {
  return new URL(path, self.registration.scope).href;
}

// Settings synced from main thread
const settings = {
  notifyInApp: false, // When true, notify even when app is focused (if session not viewed)
};

/**
 * Browser connection presence is not a presentation signal. Only a focused
 * YA window can suppress an intent, and the local opt-in may still display it
 * when that focused window is not showing the affected session.
 */
function shouldPresentNotification({
  hasFocusedClient,
  notifyInApp,
  isSessionOpen,
}) {
  if (!hasFocusedClient) return true;
  if (!notifyInApp) return false;
  return !isSessionOpen;
}

// ============ Debug Logging ============
// Logs are stored in IndexedDB for retrieval via main thread

const LOG_DB_NAME = "sw-logs";
const LOG_STORE_NAME = "logs";
const MAX_LOGS = 100;

async function openLogDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(LOG_DB_NAME, 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(LOG_STORE_NAME)) {
        db.createObjectStore(LOG_STORE_NAME, {
          keyPath: "id",
          autoIncrement: true,
        });
      }
    };
  });
}

async function swLog(level, message, data = {}) {
  const timestamp = new Date().toISOString();
  const logEntry = { timestamp, level, message, data };

  // Always log to console
  const consoleMethod =
    level === "error"
      ? console.error
      : level === "warn"
        ? console.warn
        : console.log;
  consoleMethod(`[SW ${level.toUpperCase()}]`, message, data);

  try {
    const db = await openLogDb();
    const tx = db.transaction(LOG_STORE_NAME, "readwrite");
    const store = tx.objectStore(LOG_STORE_NAME);

    // Add new log
    store.add(logEntry);

    // Prune old logs
    const countRequest = store.count();
    countRequest.onsuccess = () => {
      if (countRequest.result > MAX_LOGS) {
        const cursor = store.openCursor();
        let deleted = 0;
        const toDelete = countRequest.result - MAX_LOGS;
        cursor.onsuccess = (e) => {
          const c = e.target.result;
          if (c && deleted < toDelete) {
            c.delete();
            deleted++;
            c.continue();
          }
        };
      }
    };

    await tx.complete;
    db.close();
  } catch {
    // Silently fail if IndexedDB not available
  }
}

// Expose logs retrieval via message
async function getSwLogs() {
  try {
    const db = await openLogDb();
    const tx = db.transaction(LOG_STORE_NAME, "readonly");
    const store = tx.objectStore(LOG_STORE_NAME);

    return new Promise((resolve) => {
      const request = store.getAll();
      request.onsuccess = () => {
        db.close();
        resolve(request.result || []);
      };
      request.onerror = () => {
        db.close();
        resolve([]);
      };
    });
  } catch {
    return [];
  }
}

async function clearSwLogs() {
  try {
    const db = await openLogDb();
    const tx = db.transaction(LOG_STORE_NAME, "readwrite");
    tx.objectStore(LOG_STORE_NAME).clear();
    await tx.complete;
    db.close();
  } catch {
    // Ignore
  }
}

function openIncomingShareDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(
      INCOMING_SHARE_DB_NAME,
      INCOMING_SHARE_DB_VERSION,
    );
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(INCOMING_SHARE_STORE_NAME)) {
        db.createObjectStore(INCOMING_SHARE_STORE_NAME, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
  });
}

function generateIncomingShareId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

async function storeIncomingShare(files) {
  const db = await openIncomingShareDb();
  const id = generateIncomingShareId();
  const now = Date.now();
  const record = {
    id,
    createdAt: now,
    files: files.map((file, index) => ({
      blob: file,
      name: file.name || `shared-image-${index + 1}.png`,
      type: file.type,
      lastModified: file.lastModified || now,
    })),
  };

  await new Promise((resolve, reject) => {
    const transaction = db.transaction(INCOMING_SHARE_STORE_NAME, "readwrite");
    const store = transaction.objectStore(INCOMING_SHARE_STORE_NAME);
    const request = store.getAll();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const retained = request.result
        .filter((candidate) => {
          const fresh =
            typeof candidate?.createdAt === "number" &&
            now - candidate.createdAt <= INCOMING_SHARE_TTL_MS;
          if (!fresh && typeof candidate?.id === "string") {
            store.delete(candidate.id);
          }
          return fresh;
        })
        .sort((left, right) => left.createdAt - right.createdAt);
      while (retained.length >= MAX_PENDING_INCOMING_SHARES) {
        const oldest = retained.shift();
        if (oldest?.id) store.delete(oldest.id);
      }
      store.put(record);
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
    transaction.oncomplete = resolve;
  }).finally(() => db.close());

  return id;
}

function isImageShare(value) {
  return (
    value &&
    typeof value === "object" &&
    typeof value.type === "string" &&
    value.type.startsWith("image/") &&
    typeof value.arrayBuffer === "function"
  );
}

function clientPriority(client) {
  if (client.focused) return 2;
  if (client.visibilityState === "visible") return 1;
  return 0;
}

function clientUrlWithinScope(client, scopeUrl) {
  try {
    const url = new URL(client.url);
    return (
      url.origin === scopeUrl.origin &&
      url.pathname.startsWith(scopeUrl.pathname)
    );
  } catch {
    return false;
  }
}

function isSessionClient(client, scopeUrl) {
  if (!clientUrlWithinScope(client, scopeUrl)) return false;
  const url = new URL(client.url);
  return /\/projects\/[^/]+\/sessions\/[^/]+\/?$/.test(url.pathname);
}

function appBasePathForClient(client, scopeUrl) {
  if (!client || !clientUrlWithinScope(client, scopeUrl)) {
    return scopeUrl.pathname.replace(/\/$/, "");
  }

  const pathname = new URL(client.url).pathname;
  const relayMarker = "/-/relay/";
  const relayStart = pathname.indexOf(relayMarker);
  if (relayStart < 0) return scopeUrl.pathname.replace(/\/$/, "");
  const usernameStart = relayStart + relayMarker.length;
  const usernameEnd = pathname.indexOf("/", usernameStart);
  return usernameEnd < 0 ? pathname : pathname.slice(0, usernameEnd);
}

function chooseIncomingShareTarget(clients, scopeUrl) {
  const ordered = [...clients].sort(
    (left, right) => clientPriority(right) - clientPriority(left),
  );
  // Android hides the source PWA while its system share sheet is open. Keep
  // matchAll()'s recency order as the tiebreaker so that hidden-but-open
  // session still receives the screenshot.
  const activeSession = ordered.find((client) =>
    isSessionClient(client, scopeUrl),
  );
  if (activeSession) return new URL(activeSession.url);

  const contextClient = ordered.find((client) =>
    clientUrlWithinScope(client, scopeUrl),
  );
  const basePath = appBasePathForClient(contextClient, scopeUrl);
  return new URL(`${basePath}/new-session`, scopeUrl.origin);
}

async function handleShareTargetRequest(request) {
  const formData = await request.formData();
  const files = formData.getAll("images").filter(isImageShare);
  if (files.length === 0) {
    return new Response("No shared image was received.", { status: 415 });
  }
  if (files.length > MAX_INCOMING_SHARE_FILES) {
    return new Response("Too many shared images were received.", {
      status: 413,
    });
  }
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > MAX_INCOMING_SHARE_TOTAL_BYTES) {
    return new Response("Shared images exceed the storage limit.", {
      status: 413,
    });
  }

  const shareId = await storeIncomingShare(files);
  const clients = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const target = chooseIncomingShareTarget(
    clients,
    new URL(self.registration.scope),
  );
  target.searchParams.set(INCOMING_SHARE_QUERY_PARAM, shareId);
  return Response.redirect(target.href, 303);
}

/**
 * Streamed downloads (`src/lib/streamedDownload.ts`): a page registers a body
 * it is receiving, then opens this worker's one-time URL for it. The response
 * pulls each piece from the page as the browser writes the last, so the file
 * goes to disk without the page holding it.
 */
const STREAMED_DOWNLOAD_PATH = "__ya-download";
/** How long a registered download waits for the browser to request it. */
const STREAMED_DOWNLOAD_CLAIM_MS = 60_000;
const pendingStreamedDownloads = new Map();

function registerStreamedDownload(data, port) {
  if (!port || typeof data.id !== "string") return;
  const timer = setTimeout(() => {
    if (pendingStreamedDownloads.delete(data.id)) {
      port.postMessage({ type: "expired" });
      port.close();
    }
  }, STREAMED_DOWNLOAD_CLAIM_MS);
  pendingStreamedDownloads.set(data.id, {
    fileName: typeof data.fileName === "string" ? data.fileName : "download",
    contentType:
      typeof data.contentType === "string"
        ? data.contentType
        : "application/octet-stream",
    length:
      typeof data.length === "string" && /^\d+$/.test(data.length)
        ? data.length
        : null,
    port,
    timer,
  });
  port.postMessage({ type: "registered" });
}

function serveStreamedDownload(id) {
  const download = pendingStreamedDownloads.get(id);
  if (!download) {
    return new Response("This download has expired", { status: 404 });
  }
  pendingStreamedDownloads.delete(id);
  clearTimeout(download.timer);
  const { port } = download;
  let onReply = null;
  port.onmessage = (event) => {
    const reply = onReply;
    onReply = null;
    reply?.(event.data);
  };
  const body = new ReadableStream({
    pull(controller) {
      return new Promise((resolve) => {
        onReply = (message) => {
          if (message?.type === "chunk") {
            controller.enqueue(message.bytes);
          } else if (message?.type === "done") {
            controller.close();
            port.close();
          } else {
            controller.error(new Error(message?.message || "Download failed"));
            port.close();
          }
          resolve();
        };
        port.postMessage({ type: "pull" });
      });
    },
    cancel() {
      port.postMessage({ type: "cancel" });
      port.close();
    },
  });
  const headers = new Headers({
    "Content-Type": download.contentType,
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(download.fileName)}`,
    "X-Content-Type-Options": "nosniff",
  });
  if (download.length) headers.set("Content-Length", download.length);
  return new Response(body, { headers });
}

const STREAMED_MEDIA_PATH = "__ya-media";
const STREAMED_MEDIA_IDLE_MS = 90_000;
const STREAMED_MEDIA_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "etag",
];
// Each registration expires unless its owning page renews it.
const streamedMedia = new Map();

function renewStreamedMedia(media) {
  clearTimeout(media.timer);
  media.expiresAt = Date.now() + STREAMED_MEDIA_IDLE_MS;
  media.timer = setTimeout(media.release, STREAMED_MEDIA_IDLE_MS);
}

function registerStreamedMedia(id, port, clientId) {
  if (!port || typeof id !== "string" || streamedMedia.has(id)) return;
  const media = {
    clientId,
    port,
    requests: new Set(),
    nextRequestId: 0,
    expiresAt: 0,
    timer: undefined,
    release() {
      if (streamedMedia.get(id) !== media) return;
      streamedMedia.delete(id);
      clearTimeout(media.timer);
      for (const abort of media.requests) abort();
      port.postMessage({ type: "expired" });
      port.close();
    },
  };
  streamedMedia.set(id, media);
  port.addEventListener("close", media.release);
  port.onmessageerror = media.release;
  port.start();
  renewStreamedMedia(media);
  port.postMessage({ type: "registered" });
}

function getStreamedMedia(id) {
  const media = streamedMedia.get(id);
  if (media && Date.now() >= media.expiresAt) {
    media.release();
    return undefined;
  }
  return media;
}

function streamedMediaHeaders(source) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    // A direct navigation to a viewer URL must keep project content inert.
    "Content-Security-Policy": "sandbox; default-src 'none'",
  });
  for (const name of STREAMED_MEDIA_RESPONSE_HEADERS) {
    const value = source?.get(name);
    if (value !== null && value !== undefined) headers.set(name, value);
  }
  return headers;
}

function serveStreamedMedia(id, request) {
  const media = getStreamedMedia(id);
  if (!media)
    return new Response(null, { status: 404, headers: streamedMediaHeaders() });
  const { method, signal } = request;
  if (signal?.aborted) return Promise.reject(signal.reason);

  const { port1: port, port2: pagePort } = new MessageChannel();
  return new Promise((resolve, reject) => {
    let finished = false;
    let responded = false;
    let controller;
    let resolvePull;

    function finish(error, cancel = false) {
      if (finished) return;
      finished = true;
      media.requests.delete(abort);
      signal?.removeEventListener("abort", abort);
      if (cancel) port.postMessage({ type: "cancel" });
      port.close();
      if (error) {
        if (controller) controller.error(error);
        else reject(error);
      }
      resolvePull?.();
      resolvePull = undefined;
    }

    function abort() {
      finish(
        signal?.reason ??
          new DOMException("Media request cancelled", "AbortError"),
        true,
      );
    }

    function respond(message) {
      const { status, headers, hasBody } = message;
      const responseHeaders = streamedMediaHeaders(new Headers(headers));
      const body =
        hasBody && method === "GET" && ![204, 205, 304].includes(status)
          ? new ReadableStream(
              {
                start(streamController) {
                  controller = streamController;
                },
                pull() {
                  return new Promise((pulled) => {
                    resolvePull = pulled;
                    port.postMessage({ type: "pull" });
                  });
                },
                cancel() {
                  finish(undefined, true);
                },
              },
              { highWaterMark: 0 },
            )
          : null;
      const response = new Response(body, { status, headers: responseHeaders });
      responded = true;
      resolve(response);
      if (!body) finish(undefined, hasBody);
    }

    function fail(message) {
      if (finished) return;
      if (!responded) {
        resolve(
          new Response(null, { status: 502, headers: streamedMediaHeaders() }),
        );
        finish(undefined, true);
      } else {
        finish(new Error(message || "Media transfer failed"), true);
      }
    }

    port.onmessage = ({ data }) => {
      if (finished) return;
      try {
        if (data?.type === "response" && !responded) void respond(data);
        else if (data?.type === "chunk" && resolvePull) {
          controller.enqueue(data.bytes);
          resolvePull();
          resolvePull = undefined;
        } else if (data?.type === "done" && controller) {
          controller.close();
          finish();
        } else {
          fail(data?.message);
        }
      } catch {
        fail();
      }
    };
    port.addEventListener("close", () => {
      if (!finished) fail();
    });
    port.onmessageerror = () => fail();
    media.requests.add(abort);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      media.port.postMessage(
        {
          type: "request",
          requestId: ++media.nextRequestId,
          range: request.headers.get("range"),
          method,
        },
        [pagePort],
      );
    } catch {
      pagePort.close();
      fail();
    }
  });
}

/**
 * Media a page reads piece by piece (`src/lib/serviceWorkerMedia.ts`), played
 * from a URL here. This worker keeps nothing about it: a browser stops an idle
 * worker at will, so every request asks the page again, and the URL ends with
 * the page that made it.
 */
const PAGE_MEDIA_PATH = "__ya-page-media";
/** Longer than a page allows itself for one piece, so its reason arrives. */
const PAGE_MEDIA_READ_TIMEOUT_MS = 130_000;
/** How long any one of the open pages has to say the media is its own. */
const PAGE_MEDIA_CLAIM_MS = 1_000;
/** The same for the page known to be playing it, which may be busy. */
const PAGE_MEDIA_OWNER_CLAIM_MS = 10_000;

/** The one range a player asked for; null means the whole file. */
function requestedMediaRange(header) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) return { suffix: Number(match[2]) };
  const start = Number(match[1]);
  if (!match[2]) return { start };
  const end = Number(match[2]);
  return end < start ? null : { start, end };
}

/**
 * The type to serve, without parameters, or null for anything but audio and
 * video. A `+` suffix is refused because browsers run scripts in `+xml`.
 */
function pageMediaType(contentType) {
  if (typeof contentType !== "string") return null;
  const type = contentType.split(";", 1)[0].trim().toLowerCase();
  return /^(?:audio|video)\/[a-z0-9][a-z0-9!#$&^_.-]*$/.test(type)
    ? type
    : null;
}

/** Whether a page's reply holds bytes of a file, from `start` if it is known. */
function isPageMediaPiece(reply, start = reply.start) {
  return (
    reply.type === "piece" &&
    ArrayBuffer.isView(reply.bytes) &&
    reply.bytes.length > 0 &&
    Number.isSafeInteger(reply.start) &&
    Number.isSafeInteger(reply.total) &&
    reply.start >= 0 &&
    reply.start === start &&
    reply.start + reply.bytes.length <= reply.total
  );
}

/**
 * The answer of the page that is playing this media, with that page. A page
 * says at once that the media is its own, and only then reads it, so media no
 * page claims within `claimMs` has closed.
 */
function readPageMedia(pages, request, claimMs) {
  return new Promise((resolve) => {
    const ports = [];
    let waiting = pages.length;
    let settled = false;
    let timer;
    const finish = (reply, page) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const port of ports) port.close();
      resolve({ ...reply, page });
    };
    timer = setTimeout(() => finish({ type: "gone" }), claimMs);
    if (waiting === 0) finish({ type: "gone" });
    for (const page of pages) {
      const { port1, port2 } = new MessageChannel();
      ports.push(port1);
      port1.onmessage = ({ data }) => {
        if (settled) return;
        if (data?.type === "claimed") {
          clearTimeout(timer);
          timer = setTimeout(
            () => finish({ type: "error", message: "The page did not answer" }),
            PAGE_MEDIA_READ_TIMEOUT_MS,
          );
        } else if (data?.type !== "gone") {
          finish(data, page);
        } else {
          waiting -= 1;
          if (waiting === 0) finish(data);
        }
      };
      page.postMessage({ type: "media-read", ...request }, [port2]);
    }
  });
}

/** Bytes `first.start` to `end`, asking for each piece as the last is taken. */
function pageMediaBody(id, first, end, onFinish) {
  let next = first.start;
  let piece = first;
  return new ReadableStream(
    {
      async pull(controller) {
        try {
          piece ??= await readPageMedia(
            [first.page],
            { id, start: next, end },
            PAGE_MEDIA_OWNER_CLAIM_MS,
          );
          if (!isPageMediaPiece(piece, next)) {
            throw new Error(piece.message || "Media is unavailable");
          }
          const bytes = piece.bytes.subarray(0, end - next + 1);
          piece = null;
          next += bytes.length;
          controller.enqueue(bytes);
          if (next > end) {
            onFinish();
            controller.close();
          }
        } catch (error) {
          onFinish();
          controller.error(error);
        }
      },
      cancel: onFinish,
    },
    { highWaterMark: 0 },
  );
}

/** Keeps a media URL opened as a page from being one of this origin's. */
const PAGE_MEDIA_SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "sandbox; default-src 'none'; script-src 'none'; object-src 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function refusePageMedia(status, message, headers) {
  return new Response(message, {
    status,
    headers: { ...PAGE_MEDIA_SECURITY_HEADERS, ...headers },
  });
}

async function readFirstPageMedia(event, id, range) {
  const owner = event.clientId
    ? await self.clients.get(event.clientId)
    : undefined;
  const pages = owner
    ? [owner]
    : await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
  return readPageMedia(
    pages,
    { id, ...(range ?? { start: 0 }) },
    owner ? PAGE_MEDIA_OWNER_CLAIM_MS : PAGE_MEDIA_CLAIM_MS,
  );
}

async function answerPageMedia(event, id, onFinish) {
  const range = requestedMediaRange(event.request.headers.get("range"));
  const first = await readFirstPageMedia(event, id, range);
  if (first.type === "gone")
    return refusePageMedia(404, "This media has closed");
  if (first.type === "unsatisfiable") {
    return refusePageMedia(416, "Range not satisfiable", {
      "Content-Range": `bytes */${first.total}`,
    });
  }
  if (!isPageMediaPiece(first, range?.start)) {
    return refusePageMedia(502, first.message || "Media is unavailable");
  }
  const type = pageMediaType(first.contentType);
  if (!type) return refusePageMedia(415, "Not audio or video");

  // An open-ended request gets one piece; the player asks for the next.
  const openEnded = range && range.end === undefined && !range.suffix;
  const end = openEnded
    ? first.start + first.bytes.length - 1
    : Math.min(range?.end ?? first.total - 1, first.total - 1);
  const headers = new Headers({
    ...PAGE_MEDIA_SECURITY_HEADERS,
    "Accept-Ranges": "bytes",
    "Content-Length": String(end - first.start + 1),
    "Content-Type": type,
  });
  if (range) {
    headers.set("Content-Range", `bytes ${first.start}-${end}/${first.total}`);
  }
  return new Response(pageMediaBody(id, first, end, onFinish), {
    status: range ? 206 : 200,
    headers,
  });
}

/** Answers every request, calling `onFinish` once its body needs no more. */
async function servePageMedia(event, id, onFinish) {
  let response;
  try {
    response = await answerPageMedia(event, id, onFinish);
  } catch {
    response = refusePageMedia(502, "Media is unavailable");
  }
  if (response.status >= 400) onFinish();
  return response;
}

function relativeScopePath(url, scopeUrl) {
  if (url.origin !== scopeUrl.origin) return null;
  const scopePrefix = scopeUrl.pathname.replace(/\/$/, "");
  if (
    scopePrefix &&
    url.pathname !== scopePrefix &&
    !url.pathname.startsWith(`${scopePrefix}/`)
  ) {
    return null;
  }
  const rawRelative = scopePrefix
    ? url.pathname.slice(scopePrefix.length) || "/"
    : url.pathname || "/";
  return rawRelative.length > 1 ? rawRelative.replace(/\/+$/, "") : rawRelative;
}

/**
 * Strict scope-relative allowlist for SPA app shell caching and fallback.
 *
 * Explicitly excludes extensionless non-app pages (/design, /play), login
 * routes (case-insensitive), public share routes (/share/*, /remote/share/*),
 * API paths, assets, streamed media and downloads, page media, and unknown
 * paths so non-app HTML can never enter or be served from the shared SPA shell
 * cache.
 */
function isAppShellRoute(url, scopeUrl) {
  const relPath = relativeScopePath(url, scopeUrl);
  if (relPath === null) return false;
  if (relPath === "/") return true;
  if (
    relPath === "/projects" ||
    relPath.startsWith("/projects/") ||
    relPath === "/sessions" ||
    relPath.startsWith("/sessions/") ||
    relPath === "/inbox" ||
    relPath === "/agents" ||
    relPath === "/issues" ||
    relPath === "/git-status" ||
    relPath === "/bang-commands" ||
    relPath === "/new-session" ||
    relPath === "/file-view" ||
    relPath === "/activity" ||
    relPath === "/devices" ||
    relPath.startsWith("/devices/") ||
    relPath === "/settings" ||
    relPath.startsWith("/settings/") ||
    relPath.startsWith("/provider-sign-in/") ||
    relPath === "/-/monitor" ||
    relPath.startsWith("/-/relay/")
  ) {
    return true;
  }
  return false;
}

function isLoginRoute(url, scopeUrl) {
  const relPath = relativeScopePath(url, scopeUrl);
  if (relPath === null) return false;
  const lower = relPath.toLowerCase();
  return lower === "/login" || lower.startsWith("/login/");
}

function isNonAppDocumentPath(relPath) {
  const lower = relPath.toLowerCase();
  return (
    lower === "/design" ||
    lower === "/design.html" ||
    lower === "/play" ||
    lower === "/play.html" ||
    lower === "/api" ||
    lower.startsWith("/api/") ||
    lower === "/public-api" ||
    lower.startsWith("/public-api/") ||
    lower === "/assets" ||
    lower.startsWith("/assets/") ||
    lower === `/${STREAMED_DOWNLOAD_PATH}` ||
    lower.startsWith(`/${STREAMED_DOWNLOAD_PATH}/`) ||
    lower === `/${STREAMED_MEDIA_PATH}` ||
    lower.startsWith(`/${STREAMED_MEDIA_PATH}/`) ||
    lower === `/${PAGE_MEDIA_PATH}` ||
    lower.startsWith(`/${PAGE_MEDIA_PATH}/`)
  );
}

function isBoundedHtmlRoute(url, scopeUrl, isExplicitReload) {
  const relPath = relativeScopePath(url, scopeUrl);
  if (relPath === null || isNonAppDocumentPath(relPath)) return false;
  if (isAppShellRoute(url, scopeUrl) || isLoginRoute(url, scopeUrl)) {
    return true;
  }
  if (isExplicitReload) return true;
  return relPath.startsWith("/share/") || relPath.startsWith("/remote/share/");
}

function shellCacheNameForScope(scopeUrl) {
  return `${NAV_SHELL_CACHE_PREFIX}${NAV_SHELL_CACHE_VERSION}:${scopeUrl.pathname}`;
}

function isOwnedOldShellCache(name, scopeUrl) {
  const suffix = `:${scopeUrl.pathname}`;
  const current = shellCacheNameForScope(scopeUrl);
  return (
    name.startsWith(NAV_SHELL_CACHE_PREFIX) &&
    name.endsWith(suffix) &&
    name !== current
  );
}

function shellCacheKey(scopeUrl) {
  return new URL("./", scopeUrl).href;
}

function escapeHtmlAttribute(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildRetryHref(url, scopeUrl) {
  try {
    const next = new URL(url.href);
    if (next.origin !== scopeUrl.origin) {
      return new URL("./", scopeUrl).href;
    }
    next.searchParams.set(FRONTEND_RELOAD_QUERY_PARAM, String(Date.now()));
    // Always serialize the validated absolute same-origin URL so a pathname
    // starting with "//" can never become a protocol-relative off-origin link.
    return next.href;
  } catch {
    return new URL("./", scopeUrl).href;
  }
}

function createNavigationFallbackResponse(url, scopeUrl) {
  const retryHref = escapeHtmlAttribute(buildRetryHref(url, scopeUrl));
  const html =
    "<!doctype html>" +
    '<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    "<title>Yep Anywhere</title>" +
    "<style>" +
    "html{background:#181818;color:#e4e4e7;font:15px/1.5 system-ui,-apple-system,sans-serif}" +
    "@media(prefers-color-scheme:light){html{background:#faf9f5;color:#18181b}}" +
    "body{margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box}" +
    "main{max-width:420px;width:100%;padding:24px;border-radius:12px;background:rgba(127,127,127,.12);border:1px solid rgba(127,127,127,.28);box-sizing:border-box}" +
    "h1{margin:0 0 10px;font-size:19px;font-weight:600}" +
    "p{margin:0 0 18px;font-size:14px;opacity:.85}" +
    "a{display:inline-block;padding:10px 18px;border-radius:8px;background:#d97757;color:#fff;text-decoration:none;font-weight:500;font-size:14px}" +
    '</style></head><body><main role="alert">' +
    "<h1>Connection timed out</h1>" +
    "<p>Could not reach Yep Anywhere right now. Check your connection and try again.</p>" +
    `<a href="${retryHref}">Retry</a>` +
    "</main></body></html>";
  return new Response(html, {
    status: 503,
    statusText: "Service Unavailable",
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function extractHeadAppShellBuildId(html) {
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html);
  if (!headMatch?.[1]) return null;
  const headWithoutComments = headMatch[1].replace(/<!--[\s\S]*?-->/g, "");
  const metaMatch = APP_SHELL_META_RE.exec(headWithoutComments);
  return metaMatch?.[1] ?? null;
}

function buildPreservedHtmlHeaders(sourceHeaders, extra = {}) {
  const headers = new Headers(sourceHeaders);
  // Remove representation/validator headers that no longer describe the
  // decoded UTF-8 body while preserving CSP (frame-ancestors), Referrer-Policy,
  // and other server security headers.
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  headers.delete("etag");
  headers.delete("last-modified");
  headers.set("Content-Type", "text/html; charset=utf-8");
  for (const [key, value] of Object.entries(extra)) {
    headers.set(key, value);
  }
  return headers;
}

const WORKER_INSTANCE_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
let nextNavigationSeq = 0;

function monotonicNow() {
  if (
    typeof performance !== "undefined" &&
    typeof performance.now === "function"
  ) {
    return performance.now();
  }
  return Date.now();
}

const scopeCacheQueues = new Map();

function enqueueScopeCacheOp(scopeUrl, operation) {
  const queueKey = shellCacheNameForScope(scopeUrl);
  const previous = scopeCacheQueues.get(queueKey) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  const settled = next
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      if (scopeCacheQueues.get(queueKey) === settled) {
        scopeCacheQueues.delete(queueKey);
      }
    });
  scopeCacheQueues.set(queueKey, settled);
  return next;
}

function isBoundedHtmlNavigationResponse(response, scopeUrl, isExplicitReload) {
  if (response?.status !== 200 || response.redirected) return false;
  if (response.url) {
    try {
      const finalUrl = new URL(response.url);
      if (finalUrl.origin !== scopeUrl.origin) return false;
      if (!isBoundedHtmlRoute(finalUrl, scopeUrl, isExplicitReload)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  const contentType = (
    response.headers?.get?.("content-type") || ""
  ).toLowerCase();
  if (!contentType.includes("text/html")) return false;
  const disposition = (
    response.headers?.get?.("content-disposition") || ""
  ).toLowerCase();
  if (disposition.includes("attachment")) return false;
  return true;
}

function isCacheableShellResponse(response, scopeUrl) {
  if (!isBoundedHtmlNavigationResponse(response, scopeUrl, false)) return false;
  if (response.url) {
    try {
      const finalUrl = new URL(response.url);
      if (!isAppShellRoute(finalUrl, scopeUrl)) return false;
    } catch {
      return false;
    }
  }
  const cacheControl = (
    response.headers?.get?.("cache-control") || ""
  ).toLowerCase();
  if (cacheControl.includes("private")) return false;
  return true;
}

function isCachedShellEntryFresh(cached, nowMs) {
  const cachedAtRaw = cached?.headers?.get?.("x-ya-shell-cached-at");
  const buildId = cached?.headers?.get?.("x-ya-shell-build");
  const cachedAt = cachedAtRaw ? Number.parseInt(cachedAtRaw, 10) : Number.NaN;
  const age = nowMs - cachedAt;
  return Boolean(
    buildId &&
      Number.isFinite(cachedAt) &&
      age >= 0 &&
      age <= NAV_SHELL_MAX_AGE_MS,
  );
}

async function readResponseTextBounded(response, maxBytes, signal) {
  const declared = response.headers?.get?.("content-length");
  if (declared && /^\d+$/.test(declared)) {
    if (Number.parseInt(declared, 10) > maxBytes) {
      throw new Error("App shell exceeds byte limit");
    }
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (text.length > maxBytes) {
      throw new Error("App shell exceeds byte limit");
    }
    return text;
  }
  const reader = response.body.getReader();
  const abortReader = () => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal?.aborted) {
    abortReader();
    throw new Error("Navigation body read aborted");
  }
  signal?.addEventListener("abort", abortReader, { once: true });
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("App shell exceeds byte limit");
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", abortReader);
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

async function cacheVerifiedAppShellHtml(
  html,
  sourceHeaders,
  scopeUrl,
  startedAt,
  navSeq,
) {
  if (typeof caches === "undefined" || typeof Response === "undefined") return;
  const buildId = extractHeadAppShellBuildId(html);
  if (!buildId) return;

  await enqueueScopeCacheOp(scopeUrl, async () => {
    try {
      const cache = await caches.open(shellCacheNameForScope(scopeUrl));
      const key = shellCacheKey(scopeUrl);
      const existing = await cache.match(key);
      const existingWorkerId = existing?.headers?.get?.("x-ya-shell-worker-id");
      const existingSeqRaw = existing?.headers?.get?.("x-ya-shell-nav-seq");
      const existingSeq = existingSeqRaw
        ? Number.parseInt(existingSeqRaw, 10)
        : Number.NaN;
      const existingStartedAtRaw = existing?.headers?.get?.(
        "x-ya-shell-started-at",
      );
      const existingStartedAt = existingStartedAtRaw
        ? Number.parseInt(existingStartedAtRaw, 10)
        : Number.NaN;
      // Never allow a late-finishing older navigation to overwrite a newer shell.
      // Within the live worker instance, order strictly by monotonic navSeq so
      // same-millisecond ties and backward wall-clock steps remain deterministic.
      if (
        existingWorkerId === WORKER_INSTANCE_ID &&
        Number.isFinite(existingSeq)
      ) {
        if (existingSeq >= navSeq) {
          return;
        }
      } else if (
        Number.isFinite(existingStartedAt) &&
        existingStartedAt > startedAt
      ) {
        return;
      }

      const headers = buildPreservedHtmlHeaders(sourceHeaders, {
        "Cache-Control": "no-store",
        "X-YA-Shell-Cached-At": String(Date.now()),
        "X-YA-Shell-Started-At": String(startedAt),
        "X-YA-Shell-Worker-Id": WORKER_INSTANCE_ID,
        "X-YA-Shell-Nav-Seq": String(navSeq),
        "X-YA-Shell-Build": buildId,
      });
      await cache.put(key, new Response(html, { status: 200, headers }));
    } catch {
      // Cache storage or quota failure must fail open without breaking navigation.
    }
  });
}

async function deleteExpiredAppShellIfUnchanged(
  scopeUrl,
  expectedCachedAtRaw,
  expectedBuildId,
  expectedWorkerId,
  expectedNavSeqRaw,
) {
  if (typeof caches === "undefined") return;
  await enqueueScopeCacheOp(scopeUrl, async () => {
    try {
      const cache = await caches.open(shellCacheNameForScope(scopeUrl));
      const key = shellCacheKey(scopeUrl);
      const current = await cache.match(key);
      if (!current) return;
      if (isCachedShellEntryFresh(current, Date.now())) return;
      const currentCachedAtRaw = current.headers?.get?.("x-ya-shell-cached-at");
      const currentBuildId = current.headers?.get?.("x-ya-shell-build");
      const currentWorkerId = current.headers?.get?.("x-ya-shell-worker-id");
      const currentNavSeqRaw = current.headers?.get?.("x-ya-shell-nav-seq");
      if (
        currentCachedAtRaw === expectedCachedAtRaw &&
        currentBuildId === expectedBuildId &&
        currentWorkerId === expectedWorkerId &&
        currentNavSeqRaw === expectedNavSeqRaw
      ) {
        await cache.delete(key);
      }
    } catch {
      // Ignore cache cleanup errors.
    }
  });
}

async function matchFreshAppShellBounded(event, scopeUrl, timeoutMs) {
  if (typeof caches === "undefined") return null;
  let timer = null;
  const lookupPromise = (async () => {
    try {
      const cache = await caches.open(shellCacheNameForScope(scopeUrl));
      const key = shellCacheKey(scopeUrl);
      const cached = await cache.match(key);
      if (!cached) return null;
      if (!isCachedShellEntryFresh(cached, Date.now())) {
        const expectedCachedAtRaw = cached.headers?.get?.(
          "x-ya-shell-cached-at",
        );
        const expectedBuildId = cached.headers?.get?.("x-ya-shell-build");
        const expectedWorkerId = cached.headers?.get?.("x-ya-shell-worker-id");
        const expectedNavSeqRaw = cached.headers?.get?.("x-ya-shell-nav-seq");
        const cleanup = deleteExpiredAppShellIfUnchanged(
          scopeUrl,
          expectedCachedAtRaw,
          expectedBuildId,
          expectedWorkerId,
          expectedNavSeqRaw,
        );
        if (typeof event.waitUntil === "function") event.waitUntil(cleanup);
        return null;
      }
      const headers = new Headers(cached.headers);
      headers.set("X-YA-Shell-Fallback", "cache");
      return new Response(cached.body, {
        status: cached.status,
        statusText: cached.statusText,
        headers,
      });
    } catch {
      return null;
    }
  })();

  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(1, timeoutMs));
  });
  try {
    return await Promise.race([lookupPromise, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function fetchNavigationAttempt(
  request,
  cacheMode,
  budgetMs,
  scopeUrl,
  shouldBoundHtmlBody,
  isExplicitReload,
  eligibleForShell,
) {
  const timeoutMs = Math.max(1, budgetMs);
  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  let timedOut = false;
  let onTimeout = () => undefined;
  const timeoutPromise = new Promise((_, reject) => {
    onTimeout = () => {
      const err = new Error("Navigation fetch timed out");
      err.name = "TimeoutError";
      reject(err);
    };
  });
  const timer = setTimeout(() => {
    timedOut = true;
    controller?.abort();
    onTimeout();
  }, timeoutMs);

  try {
    const init = controller
      ? { cache: cacheMode, signal: controller.signal }
      : { cache: cacheMode };
    const response = await Promise.race([fetch(request, init), timeoutPromise]);
    if (
      !shouldBoundHtmlBody ||
      !isBoundedHtmlNavigationResponse(response, scopeUrl, isExplicitReload)
    ) {
      return { response, html: null, sourceHeaders: null, timedOut: false };
    }
    // Bound the small entry HTML body read under the same monotonic deadline on
    // both ordinary SPA navigations and forced reloads (/login/*, __ya_reload)
    // so a headers-then-stalled-body response still falls back within budget.
    const html = await Promise.race([
      readResponseTextBounded(
        response,
        MAX_APP_SHELL_BYTES,
        controller?.signal,
      ),
      timeoutPromise,
    ]);
    const cacheable =
      eligibleForShell && isCacheableShellResponse(response, scopeUrl);
    const preservedHeaders = buildPreservedHtmlHeaders(response.headers);
    return {
      response: new Response(html, {
        status: response.status,
        statusText: response.statusText,
        headers: preservedHeaders,
      }),
      html: cacheable ? html : null,
      sourceHeaders: cacheable ? response.headers : null,
      timedOut: false,
    };
  } catch (error) {
    return {
      response: null,
      html: null,
      sourceHeaders: null,
      timedOut,
      error,
    };
  } finally {
    clearTimeout(timer);
  }
}

function scheduleShellCacheWrite(
  event,
  html,
  sourceHeaders,
  scopeUrl,
  startedAt,
  navSeq,
) {
  if (!html || !sourceHeaders) return;
  const writePromise = cacheVerifiedAppShellHtml(
    html,
    sourceHeaders,
    scopeUrl,
    startedAt,
    navSeq,
  );
  if (typeof event.waitUntil === "function") {
    event.waitUntil(writePromise);
  } else {
    void writePromise;
  }
}

async function handleNavigationFetch(event, url, scopeUrl) {
  const isAppRoute = isAppShellRoute(url, scopeUrl);
  const isLogin = isLoginRoute(url, scopeUrl);
  const isExplicitReload = url.searchParams.has(FRONTEND_RELOAD_QUERY_PARAM);
  const isForcedReload = isLogin || isExplicitReload;
  const cacheMode = isForcedReload ? "reload" : "no-cache";
  const eligibleForShell = !isForcedReload && isAppRoute;
  const shouldBoundHtmlBody = isBoundedHtmlRoute(
    url,
    scopeUrl,
    isExplicitReload,
  );

  const navSeq = ++nextNavigationSeq;
  const startedAtWallMs = Date.now();
  const deadlineMonoMs = monotonicNow() + NAVIGATION_TIMEOUT_MS;

  const attempt = await fetchNavigationAttempt(
    event.request,
    cacheMode,
    deadlineMonoMs - monotonicNow(),
    scopeUrl,
    shouldBoundHtmlBody,
    isExplicitReload,
    eligibleForShell,
  );
  if (attempt.response) {
    if (eligibleForShell && attempt.html) {
      scheduleShellCacheWrite(
        event,
        attempt.html,
        attempt.sourceHeaders,
        scopeUrl,
        startedAtWallMs,
        navSeq,
      );
    }
    return attempt.response;
  }

  // Network failed or stalled past budget (headers or body). Prefer a verified,
  // unexpired cached SPA shell within a bounded cache lookup timeout so a slow
  // Cache Storage backend can never leave the navigation blank.
  if (eligibleForShell) {
    const cached = await matchFreshAppShellBounded(
      event,
      scopeUrl,
      CACHE_LOOKUP_TIMEOUT_MS,
    );
    if (cached) return cached;
  }

  // On a fast network reset with monotonic budget remaining, make one bounded retry.
  if (!attempt.timedOut) {
    const remaining = deadlineMonoMs - monotonicNow();
    if (remaining >= MIN_RETRY_BUDGET_MS) {
      const retry = await fetchNavigationAttempt(
        event.request,
        cacheMode,
        remaining,
        scopeUrl,
        shouldBoundHtmlBody,
        isExplicitReload,
        eligibleForShell,
      );
      if (retry.response) {
        if (eligibleForShell && retry.html) {
          scheduleShellCacheWrite(
            event,
            retry.html,
            retry.sourceHeaders,
            scopeUrl,
            startedAtWallMs,
            navSeq,
          );
        }
        return retry.response;
      }
    }
  }

  return createNavigationFallbackResponse(url, scopeUrl);
}

/**
 * Bounded network-first fetch for same-origin GET navigation requests.
 *
 * - Always uses controlled, abortable explicit fetches so `cache: "no-cache"`
 *   revalidation and `cache: "reload"` overrides are enforced end-to-end across
 *   both headers and initial HTML body reads.
 * - Host picker (/login, case-insensitive) and explicit __ya_reload navigations
 *   always use cache: "reload" and never serve a cached shell.
 * - Only intercepts same-origin GET navigations — hashed assets stay immutable.
 */
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const scopeUrl = new URL(self.registration.scope);
  const scopePath = scopeUrl.pathname.replace(/\/$/, "");
  const shareTargetPath = `${scopePath}/share-target`;
  if (
    event.request.method === "POST" &&
    url.origin === scopeUrl.origin &&
    (url.pathname === shareTargetPath || url.pathname === `${shareTargetPath}/`)
  ) {
    event.respondWith(handleShareTargetRequest(event.request));
    return;
  }

  const streamedDownloadPrefix = `${scopePath}/${STREAMED_DOWNLOAD_PATH}/`;
  if (
    event.request.method === "GET" &&
    url.origin === scopeUrl.origin &&
    url.pathname.startsWith(streamedDownloadPrefix)
  ) {
    const id = url.pathname
      .slice(streamedDownloadPrefix.length)
      .split("/", 1)[0];
    event.respondWith(serveStreamedDownload(id));
    return;
  }

  const pageMediaPrefix = `${scopePath}/${PAGE_MEDIA_PATH}/`;
  if (
    event.request.method === "GET" &&
    url.origin === scopeUrl.origin &&
    url.pathname.startsWith(pageMediaPrefix)
  ) {
    const id = url.pathname.slice(pageMediaPrefix.length).split("/", 1)[0];
    event.waitUntil(
      new Promise((finish) => {
        event.respondWith(servePageMedia(event, id, finish));
      }),
    );
    return;
  }

  const method = event.request.method || "GET";
  const streamedMediaPrefix = `${scopePath}/${STREAMED_MEDIA_PATH}/`;
  if (
    (method === "GET" || method === "HEAD") &&
    url.origin === scopeUrl.origin &&
    url.pathname.startsWith(streamedMediaPrefix)
  ) {
    const id = url.pathname.slice(streamedMediaPrefix.length).split("/", 1)[0];
    event.respondWith(serveStreamedMedia(id, event.request));
    return;
  }

  if (
    event.request.mode === "navigate" &&
    method === "GET" &&
    url.origin === scopeUrl.origin &&
    (scopePath === "" ||
      url.pathname === scopePath ||
      url.pathname.startsWith(`${scopePath}/`))
  ) {
    event.respondWith(handleNavigationFetch(event, url, scopeUrl));
  }
});

/**
 * Service Worker Lifecycle: Install & Activate
 *
 * Activate immediately and claim open windows without navigating them. Disable
 * navigationPreload (explicit bounded fetches enforce cache mode and abort
 * semantics) and prune only older shell caches belonging to this registration's
 * scope. All storage/preload housekeeping fails open.
 */
self.addEventListener("install", (_event) => {
  self.skipWaiting();
});

async function disableNavigationPreloadSafe() {
  try {
    await self.registration?.navigationPreload?.disable?.();
  } catch {
    // Unsupported or rejected navigationPreload must not block activation.
  }
}

async function cleanupOwnedShellCachesSafe() {
  if (typeof caches === "undefined") return;
  try {
    const scopeUrl = new URL(self.registration.scope);
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((name) => isOwnedOldShellCache(name, scopeUrl))
        .map((name) => caches.delete(name)),
    );
  } catch {
    // Cache storage unavailable: fail open.
  }
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      disableNavigationPreloadSafe(),
      cleanupOwnedShellCachesSafe(),
    ]),
  );
});

/**
 * Handle messages from main thread
 */
self.addEventListener("message", async (event) => {
  if (event.data?.type === "streamed-download") {
    registerStreamedDownload(event.data, event.ports[0]);
    return;
  }
  if (event.data?.type === "media-hello") {
    event.ports[0]?.postMessage({ type: "media-ready" });
    return;
  }
  // "streamed-download-keepalive" needs no handling: receiving a message is
  // what keeps the worker alive while a download is still being written.

  const type = event.data?.type;
  if (type === "streamed-media-register") {
    registerStreamedMedia(event.data.id, event.ports[0], event.source?.id);
    return;
  }
  if (
    type === "streamed-media-keepalive" ||
    type === "streamed-media-unregister"
  ) {
    const media = getStreamedMedia(event.data.id);
    if (media && media.clientId === event.source?.id) {
      if (type === "streamed-media-keepalive") renewStreamedMedia(media);
      else media.release();
    }
    return;
  }

  if (event.data?.type === "setting-update") {
    const { key, value } = event.data;
    // Every mounted settings hook resyncs its value, so log only real changes.
    if (key in settings && settings[key] !== value) {
      settings[key] = value;
      await swLog("info", `Setting updated: ${key} = ${value}`);
    }
  }

  // Log retrieval for debugging
  if (event.data?.type === "get-sw-logs") {
    const logs = await getSwLogs();
    event.ports[0]?.postMessage({ logs });
  }

  // Clear logs
  if (event.data?.type === "clear-sw-logs") {
    await clearSwLogs();
    event.ports[0]?.postMessage({ cleared: true });
  }
});

/**
 * Handle incoming push notifications
 */
self.addEventListener("push", (event) => {
  if (!event.data) {
    event.waitUntil(swLog("warn", "Push event with no data"));
    return;
  }

  let data;
  try {
    data = event.data.json();
  } catch (e) {
    event.waitUntil(
      swLog("error", "Failed to parse push data", { error: e.message }),
    );
    return;
  }

  event.waitUntil(
    swLog("info", "Push received", {
      type: data.type,
      sessionId: data.sessionId,
      projectId: data.projectId,
    }).then(() => handlePush(data)),
  );
});

async function handlePush(data) {
  // Check app window state for notification suppression
  const clients = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });

  const focusedClients = clients.filter((client) => client.focused);
  const hasFocusedClient = focusedClients.length > 0;

  // Handle dismiss payload - close matching notification
  if (data.type === "dismiss") {
    const notifications = await self.registration.getNotifications({
      tag: `session-${data.sessionId}`,
    });
    for (const notification of notifications) {
      notification.close();
    }
    return;
  }

  // Test notifications always show (user explicitly requested them)
  if (data.type === "test") {
    // Urgency controls notification behavior:
    // - normal: auto-dismiss (requireInteraction: false)
    // - persistent: stays visible until dismissed (requireInteraction: true)
    // - silent: no sound (silent: true)
    const urgency = data.urgency || "normal";
    const options = {
      body: data.message || "Test notification",
      tag: "test",
      icon: assetUrl("icon-192.png"),
      badge: assetUrl("badge-96.png"),
      requireInteraction: urgency === "persistent",
      silent: urgency === "silent",
    };
    return self.registration.showNotification("Yep Anywhere", options);
  }

  const sessionId = data.sessionId;
  const isSessionOpen = Boolean(
    sessionId &&
      focusedClients.some((client) =>
        client.url?.includes(`/sessions/${sessionId}`),
      ),
  );
  if (
    !shouldPresentNotification({
      hasFocusedClient,
      notifyInApp: settings.notifyInApp,
      isSessionOpen,
    })
  ) {
    console.log(
      isSessionOpen
        ? "[SW] Session is open in focused window, skipping notification"
        : "[SW] App is focused, skipping notification",
    );
    return;
  }

  // Handle different notification types
  if (data.type === "pending-input") {
    return showPendingInputNotification(data);
  }

  if (data.type === "session-halted") {
    return showSessionHaltedNotification(data);
  }

  if (data.type === "project-inactive") {
    return showProjectInactiveNotification(data);
  }

  if (data.type === "ya-inactive") {
    return showYaInactiveNotification(data);
  }

  console.warn("[SW] Unknown push type:", data.type);
}

async function showPendingInputNotification(data) {
  const title = data.projectName || "Yep Anywhere";
  const options = {
    body: data.summary || "Waiting for input",
    tag: `session-${data.sessionId}`,
    icon: assetUrl("icon-192.png"),
    badge: assetUrl("badge-96.png"),
    data: {
      sessionId: data.sessionId,
      projectId: data.projectId,
    },
    requireInteraction: true,
  };

  await swLog("info", "Showing pending-input notification", {
    sessionId: data.sessionId,
    inputType: data.inputType,
  });

  return self.registration.showNotification(title, options);
}

function showSessionHaltedNotification(data) {
  const title = data.projectName || "Yep Anywhere";
  const reasonText = {
    completed: "Task completed",
    error: "Task encountered an error",
    idle: "Task stopped",
  };
  const body = reasonText[data.reason] || "Session stopped";

  const options = {
    body,
    tag: `session-halted-${data.sessionId}`,
    icon: assetUrl("icon-192.png"),
    badge: assetUrl("badge-96.png"),
    data: {
      sessionId: data.sessionId,
      projectId: data.projectId,
    },
  };

  return self.registration.showNotification(title, options);
}

function showProjectInactiveNotification(data) {
  const title = data.projectName || "Yep Anywhere";
  const options = {
    body: "Project is inactive",
    tag: `project-inactive-${data.projectId}`,
    icon: assetUrl("icon-192.png"),
    badge: assetUrl("badge-96.png"),
    data: {
      target: "project",
      projectId: data.projectId,
    },
  };

  return self.registration.showNotification(title, options);
}

function showYaInactiveNotification() {
  const options = {
    body: "All projects are inactive",
    tag: "ya-inactive",
    icon: assetUrl("icon-192.png"),
    badge: assetUrl("badge-96.png"),
    data: {
      target: "projects",
    },
  };

  return self.registration.showNotification("Yep Anywhere", options);
}

/**
 * Handle notification clicks.
 */
self.addEventListener("notificationclick", (event) => {
  const notification = event.notification;
  const data = notification.data || {};

  notification.close();

  event.waitUntil(handleNotificationClick(data));
});

async function handleNotificationClick(data) {
  const { sessionId, projectId, target } = data;

  await swLog("info", "Notification clicked", {
    sessionId,
    projectId,
    target,
  });

  if (target === "project") {
    return openProject(projectId);
  }

  if (target === "projects") {
    return openProjects();
  }

  return openSession(sessionId, projectId);
}

/**
 * Open the session in the app window
 */
async function openSession(sessionId, projectId) {
  // Build the URL to open - must be absolute for Android compatibility
  // Use relative paths (./) so URL API properly resolves against SW scope
  // (absolute paths like /foo would ignore the scope's path prefix like /remote/)
  let path = "./";
  if (sessionId && projectId) {
    path = `./projects/${encodeURIComponent(projectId)}/sessions/${sessionId}`;
  }
  return openAppPath(path, {
    sessionId,
    projectId,
    matchClient: (client) => sessionId && client.url.includes(sessionId),
  });
}

async function openProject(projectId) {
  const path = projectId
    ? `./projects?project=${encodeURIComponent(projectId)}`
    : "./projects";
  return openAppPath(path, {
    projectId,
    matchClient: (client) =>
      isProjectsPageUrl(client.url) ||
      (projectId &&
        client.url.includes(`project=${encodeURIComponent(projectId)}`)),
  });
}

async function openProjects() {
  return openAppPath("./projects", {
    matchClient: (client) => isProjectsPageUrl(client.url),
  });
}

function isProjectsPageUrl(url) {
  try {
    return new URL(url).pathname.endsWith("/projects");
  } catch {
    return false;
  }
}

async function openAppPath(path, context) {
  const url = new URL(path, self.registration.scope).href;
  const { matchClient, ...logContext } = context;

  await swLog("info", "Opening app URL", { url, ...logContext });

  // Try to focus an existing matching window, or open a new one.
  // includeUncontrolled: true ensures we find windows that haven't been claimed yet
  const clients = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });

  await swLog("info", "Found clients", {
    count: clients.length,
    urls: clients.map((c) => c.url),
  });

  // Look for an existing window we can focus
  for (const client of clients) {
    if (matchClient?.(client)) {
      await swLog("info", "Focusing existing matching window");
      return client.focus();
    }
  }

  // Try to navigate an existing window
  for (const client of clients) {
    if ("navigate" in client) {
      await swLog("info", "Navigating existing window", {
        clientUrl: client.url,
      });
      try {
        await client.navigate(url);
        return client.focus();
      } catch (e) {
        await swLog("error", "Failed to navigate window", { error: e.message });
      }
    }
  }

  // Open a new window as fallback
  if (self.clients.openWindow) {
    await swLog("info", "Opening new window");
    try {
      return await self.clients.openWindow(url);
    } catch (e) {
      await swLog("error", "Failed to open window", { error: e.message, url });
    }
  } else {
    await swLog("error", "openWindow not available");
  }
}
