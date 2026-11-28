// @vitest-environment node

import { readFileSync } from "node:fs";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const serviceWorkerSource = readFileSync(
  new URL("../../public/sw.js", import.meta.url),
  "utf8",
);

const RECOVERY_SHELL_HTML =
  '<!doctype html><html><head><meta name="ya-app-shell" content="abcdef0123456789" /></head><body><div id="root">app</div></body></html>';
const RECOVERY_SHELL_V2_HTML =
  '<!doctype html><html><head><meta name="ya-app-shell" content="fedcba9876543210" /></head><body><div id="root">app-v2</div></body></html>';

interface MockCacheStore {
  entries: Map<string, Response>;
  put: ReturnType<typeof vi.fn>;
  match: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
}

function createMockCaches(initial: Record<string, Map<string, Response>> = {}) {
  const stores = new Map<string, MockCacheStore>();
  const ensureStore = (name: string): MockCacheStore => {
    let store = stores.get(name);
    if (!store) {
      const entries = initial[name] ?? new Map<string, Response>();
      store = {
        entries,
        put: vi.fn(async (key: string, value: Response) => {
          entries.set(key, value.clone());
        }),
        match: vi.fn(async (key: string) => entries.get(key)?.clone()),
        delete: vi.fn(async (key: string) => entries.delete(key)),
      };
      stores.set(name, store);
    }
    return store;
  };
  for (const name of Object.keys(initial)) ensureStore(name);

  return {
    stores,
    api: {
      open: vi.fn(async (name: string) => ensureStore(name)),
      keys: vi.fn(async () => Array.from(stores.keys())),
      delete: vi.fn(async (name: string) => stores.delete(name)),
    },
  };
}

type WorkerListener = (event: {
  request?: { method?: string; mode: string; url: string };
  respondWith?: (pending: Promise<Response>) => void;
  waitUntil?: (pending: Promise<unknown>) => void;
}) => void;

function loadServiceWorker(
  options: {
    scope?: string;
    fetchImpl?: (
      request: unknown,
      init?: { cache?: string; signal?: AbortSignal },
    ) => Promise<Response>;
    cachesApi?: unknown;
    preloadDisable?: () => Promise<void>;
    performanceNow?: () => number;
  } = {},
) {
  const scope = options.scope ?? "https://example.test/";
  const listeners = new Map<string, WorkerListener>();
  const claim = vi.fn(async () => undefined);
  const disablePreload = vi.fn(
    options.preloadDisable ?? (async () => undefined),
  );
  const fetchMock = vi.fn(
    options.fetchImpl ??
      (async () =>
        new Response(RECOVERY_SHELL_HTML, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "frame-ancestors 'none'",
            "Referrer-Policy": "strict-origin-when-cross-origin",
          },
        })),
  );
  const mockCaches = createMockCaches();
  const workerGlobal = {
    addEventListener: vi.fn((type: string, listener: WorkerListener) => {
      listeners.set(type, listener);
    }),
    skipWaiting: vi.fn(),
    clients: {
      claim,
      matchAll: vi.fn(async () => [
        {
          focused: true,
          url: "https://example.test/projects/example/sessions/old-client",
        },
      ]),
    },
    registration: {
      scope,
      navigationPreload: { disable: disablePreload },
      getNotifications: vi.fn(async () => []),
      showNotification: vi.fn(async () => undefined),
    },
  };
  const context = vm.createContext({
    AbortController,
    Date,
    Headers,
    Request,
    Response,
    TextDecoder,
    URL,
    Uint8Array,
    caches: options.cachesApi ?? mockCaches.api,
    clearTimeout,
    console: {
      error: vi.fn(),
      log: vi.fn(),
      warn: vi.fn(),
    },
    fetch: fetchMock,
    performance: options.performanceNow
      ? { now: options.performanceNow }
      : performance,
    self: workerGlobal,
    setTimeout,
  });
  new vm.Script(serviceWorkerSource, { filename: "sw.js" }).runInContext(
    context,
  );

  return { claim, disablePreload, fetch: fetchMock, listeners, mockCaches };
}

async function dispatchNavigate(
  worker: ReturnType<typeof loadServiceWorker>,
  url: string,
  extra: { method?: string } = {},
) {
  const request = {
    method: extra.method ?? "GET",
    mode: "navigate",
    url,
  };
  let responsePromise: Promise<Response> | undefined;
  const waitPromises: Promise<unknown>[] = [];

  worker.listeners.get("fetch")?.({
    request,
    respondWith: (pending) => {
      responsePromise = pending;
    },
    waitUntil: (pending) => {
      waitPromises.push(pending);
    },
  });

  const response = responsePromise ? await responsePromise : undefined;
  await Promise.allSettled(waitPromises);
  return { request, response, waitPromises };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("service worker frontend reload and navigation resilience", () => {
  it("claims clients, disables navigationPreload, cleans only this scope's old caches, and fails open", async () => {
    const mockCaches = createMockCaches({
      "ya-nav-shell-v0:/remote/": new Map(),
      "ya-nav-shell-v1:/remote/": new Map(),
      "ya-nav-shell-v0:/": new Map(),
      "other-app-cache": new Map(),
    });
    const worker = loadServiceWorker({
      scope: "https://example.test/remote/",
      cachesApi: mockCaches.api,
      preloadDisable: async () => {
        throw new Error("preload denied");
      },
    });
    let activation: Promise<unknown> | undefined;

    worker.listeners.get("activate")?.({
      waitUntil: (pending) => {
        activation = pending;
      },
    });
    await activation;

    expect(worker.claim).toHaveBeenCalledOnce();
    expect(worker.disablePreload).toHaveBeenCalledOnce();
    expect(mockCaches.stores.has("ya-nav-shell-v0:/remote/")).toBe(false);
    expect(mockCaches.stores.has("ya-nav-shell-v1:/remote/")).toBe(true);
    // Other scope on same origin and unrelated caches must be untouched.
    expect(mockCaches.stores.has("ya-nav-shell-v0:/")).toBe(true);
    expect(mockCaches.stores.has("other-app-cache")).toBe(true);
  });

  it("reloads /login (case-insensitive) and __ya_reload from network and never serves a cached shell", async () => {
    const worker = loadServiceWorker();
    await dispatchNavigate(worker, "https://example.test/projects");
    expect(
      worker.mockCaches.stores.get("ya-nav-shell-v1:/")?.entries.size,
    ).toBe(1);

    worker.fetch.mockRejectedValueOnce(new Error("offline"));
    worker.fetch.mockRejectedValueOnce(new Error("still offline"));
    const loginUpper = await dispatchNavigate(
      worker,
      "https://example.test/LOGIN",
    );
    expect(worker.fetch).toHaveBeenCalledWith(
      loginUpper.request,
      expect.objectContaining({ cache: "reload" }),
    );
    expect(loginUpper.response?.status).toBe(503);

    const scopedWorker = loadServiceWorker({
      scope: "https://example.test/remote/",
    });
    const remoteLogin = await dispatchNavigate(
      scopedWorker,
      "https://example.test/remote/login",
    );
    expect(scopedWorker.fetch).toHaveBeenCalledWith(
      remoteLogin.request,
      expect.objectContaining({ cache: "reload" }),
    );

    const explicitReload = await dispatchNavigate(
      worker,
      "https://example.test/inbox?__ya_reload=12345",
    );
    expect(worker.fetch).toHaveBeenCalledWith(
      explicitReload.request,
      expect.objectContaining({ cache: "reload" }),
    );
  });

  it("caches only head-verified SPA shells and rejects comment-spoofed, private, attachment, and non-app routes", async () => {
    const worker = loadServiceWorker({
      fetchImpl: async (req) => {
        const pathname = new URL((req as { url: string }).url).pathname;
        if (pathname === "/inbox") {
          return new Response(
            '<!doctype html><html><head><!-- <meta name="ya-app-shell" content="abcdef0123456789" /> --></head><body>spoof</body></html>',
            { status: 200, headers: { "Content-Type": "text/html" } },
          );
        }
        if (pathname === "/settings") {
          return new Response(RECOVERY_SHELL_HTML, {
            status: 200,
            headers: {
              "Content-Type": "text/html",
              "Cache-Control": "private, no-cache",
            },
          });
        }
        if (pathname === "/activity") {
          return new Response(RECOVERY_SHELL_HTML, {
            status: 200,
            headers: {
              "Content-Type": "text/html",
              "Content-Disposition": "attachment; filename=app.html",
            },
          });
        }
        return new Response(RECOVERY_SHELL_HTML, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "frame-ancestors 'none'",
          },
        });
      },
    });

    for (const excludedPath of [
      "/design",
      "/design.html",
      "/play",
      "/play.html",
      "/share/secret-token",
      "/remote/share/secret-token",
      "/api/version",
      "/unknown-route",
      "/inbox", // marker only inside HTML comment
      "/settings", // Cache-Control: private
      "/activity", // Content-Disposition: attachment
    ]) {
      await dispatchNavigate(worker, `https://example.test${excludedPath}`);
    }

    expect(
      worker.mockCaches.stores.get("ya-nav-shell-v1:/")?.entries.size ?? 0,
    ).toBe(0);

    await dispatchNavigate(
      worker,
      "https://example.test/-/relay/macbook/inbox",
    );
    expect(
      worker.mockCaches.stores.get("ya-nav-shell-v1:/")?.entries.size,
    ).toBe(1);
  });

  it("preserves server security headers on fallback, bounds stalled bodies, and expires shells after 24h", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T12:00:00.000Z"));
    const worker = loadServiceWorker();

    // Seed warm cache with server CSP + Referrer-Policy.
    await dispatchNavigate(
      worker,
      "https://example.test/-/relay/macbook/new-session",
    );

    // Simulate 200 headers arriving immediately followed by a stalled body!
    worker.fetch.mockImplementationOnce(
      async (_req, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => {
                try {
                  controller.error(new Error("aborted"));
                } catch {
                  // already closed
                }
              });
            },
          }),
          {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        ),
    );

    const stalledBodyPending = dispatchNavigate(
      worker,
      "https://example.test/-/relay/macbook/inbox",
    );
    await vi.advanceTimersByTimeAsync(3600);
    const stalledBodyResult = await stalledBodyPending;

    expect(stalledBodyResult.response?.status).toBe(200);
    expect(stalledBodyResult.response?.headers.get("x-ya-shell-fallback")).toBe(
      "cache",
    );
    expect(
      stalledBodyResult.response?.headers.get("content-security-policy"),
    ).toBe("frame-ancestors 'none'");
    expect(stalledBodyResult.response?.headers.get("referrer-policy")).toBe(
      "strict-origin-when-cross-origin",
    );

    // Advance 25 hours -> cached shell expired -> 503 recovery with same-origin escaped Retry URL.
    vi.setSystemTime(new Date("2026-11-29T13:00:00.000Z"));
    worker.fetch.mockImplementationOnce(
      (_req, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    );
    const expiredPending = dispatchNavigate(
      worker,
      'https://example.test//evil.example/inbox?q="><script>alert(1)</script>',
    );
    await vi.advanceTimersByTimeAsync(3600);
    const expiredResult = await expiredPending;

    expect(expiredResult.response?.status).toBe(503);
    const fallbackHtml = (await expiredResult.response?.text()) ?? "";
    expect(fallbackHtml).toContain("Connection timed out");
    expect(fallbackHtml).not.toContain("<script>");
    const hrefMatch = /href="([^"]+)"/.exec(fallbackHtml);
    expect(hrefMatch?.[1]).toBeTruthy();
    const resolvedRetry = new URL(
      hrefMatch![1]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"'),
      "https://example.test/",
    );
    expect(resolvedRetry.origin).toBe("https://example.test");
  });

  it("prevents a late-finishing older response from overwriting a newer cached shell", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T12:00:00.000Z"));

    let releaseOlder!: () => void;
    const olderGate = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    let call = 0;
    const worker = loadServiceWorker({
      fetchImpl: async () => {
        call += 1;
        if (call === 1) {
          await olderGate;
          return new Response(RECOVERY_SHELL_HTML, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return new Response(RECOVERY_SHELL_V2_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    });

    // Older navigation starts at t=0 and stays in flight.
    const olderNav = dispatchNavigate(worker, "https://example.test/inbox");
    // Newer navigation starts at t=1000ms and completes immediately with v2.
    vi.setSystemTime(new Date("2026-11-28T12:00:01.000Z"));
    await dispatchNavigate(worker, "https://example.test/projects");

    // Older navigation now completes later; it must NOT overwrite v2 in cache!
    releaseOlder();
    await olderNav;

    const cached = worker.mockCaches.stores
      .get("ya-nav-shell-v1:/")
      ?.entries.get("https://example.test/");
    expect(cached?.headers.get("x-ya-shell-build")).toBe("fedcba9876543210");
  });

  it("preserves real redirects and fails open when Cache Storage hangs or throws", async () => {
    vi.useFakeTimers();
    const hangingCaches = {
      open: vi.fn(() => new Promise(() => undefined)),
      keys: vi.fn(async () => []),
      delete: vi.fn(async () => false),
    };
    const worker = loadServiceWorker({
      cachesApi: hangingCaches,
      fetchImpl: async (req) => {
        const pathname = new URL((req as { url: string }).url).pathname;
        if (pathname === "/old-redirect") {
          return new Response(null, {
            status: 302,
            headers: { Location: "/projects" },
          });
        }
        throw new Error("offline");
      },
    });

    const redirectRes = await dispatchNavigate(
      worker,
      "https://example.test/old-redirect",
    );
    expect(redirectRes.response?.status).toBe(302);
    expect(redirectRes.response?.headers.get("location")).toBe("/projects");

    // When network fails and Cache Storage hangs forever, lookup times out in
    // 300ms and returns the 503 recovery page instead of hanging blank.
    const hangingPending = dispatchNavigate(
      worker,
      "https://example.test/inbox",
    );
    await vi.advanceTimersByTimeAsync(4000);
    const hangingResult = await hangingPending;
    expect(hangingResult.response?.status).toBe(503);
  });

  it("bounds stalled HTML bodies on forced reloads (__ya_reload and /login) without caching them", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T12:00:00.000Z"));
    const worker = loadServiceWorker();

    const makeStalledHtml = (_req: unknown, init?: { signal?: AbortSignal }) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => {
                try {
                  controller.error(new Error("aborted"));
                } catch {
                  // already closed
                }
              });
            },
          }),
          {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        ),
      );

    worker.fetch.mockImplementationOnce(makeStalledHtml);
    const reloadPending = dispatchNavigate(
      worker,
      "https://example.test/-/relay/macbook/inbox?__ya_reload=1700000000000",
    );
    await vi.advanceTimersByTimeAsync(3600);
    const reloadResult = await reloadPending;
    expect(reloadResult.response?.status).toBe(503);

    worker.fetch.mockImplementationOnce(makeStalledHtml);
    const loginPending = dispatchNavigate(worker, "https://example.test/login");
    await vi.advanceTimersByTimeAsync(3600);
    const loginResult = await loginPending;
    expect(loginResult.response?.status).toBe(503);

    worker.fetch.mockImplementationOnce(makeStalledHtml);
    const loginRelayPending = dispatchNavigate(
      worker,
      "https://example.test/login/relay?__ya_reload=1700000000001",
    );
    await vi.advanceTimersByTimeAsync(3600);
    const loginRelayResult = await loginRelayPending;
    expect(loginRelayResult.response?.status).toBe(503);

    worker.fetch.mockImplementationOnce(makeStalledHtml);
    const loginDirectPending = dispatchNavigate(
      worker,
      "https://example.test/login/direct",
    );
    await vi.advanceTimersByTimeAsync(3600);
    const loginDirectResult = await loginDirectPending;
    expect(loginDirectResult.response?.status).toBe(503);
    expect(worker.fetch).toHaveBeenLastCalledWith(
      loginDirectResult.request,
      expect.objectContaining({ cache: "reload" }),
    );

    // None of the forced reloads or login routes may ever write to the shell cache.
    expect(
      worker.mockCaches.stores.get("ya-nav-shell-v1:/")?.entries.size ?? 0,
    ).toBe(0);
  });

  it("keeps retry budget bounded by monotonic time even when wall clock steps backward", async () => {
    vi.useFakeTimers();
    let wallOffsetMs = 0;
    let monoMs = 1000;
    const baseNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => baseNow() + wallOffsetMs);

    let call = 0;
    const worker = loadServiceWorker({
      performanceNow: () => monoMs,
      fetchImpl: (_req, init) => {
        call += 1;
        if (call === 1) {
          return new Promise((_resolve, reject) => {
            setTimeout(() => {
              // Advance monotonic clock by 3100ms (leaving 400ms < MIN_RETRY_BUDGET_MS)
              // while wall clock Date.now() steps backward by 60 seconds.
              monoMs += 3100;
              wallOffsetMs = -60_000;
              reject(new Error("connection reset"));
            }, 3100);
          });
        }
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        });
      },
    });

    const pending = dispatchNavigate(
      worker,
      "https://example.test/inbox?__ya_reload=1",
    );
    await vi.advanceTimersByTimeAsync(3600);
    const result = await pending;

    expect(result.response?.status).toBe(503);
    // Because 3100ms elapsed monotonically (leaving 400ms < 500ms), no second
    // attempt may start despite Date.now() stepping backward by 60s.
    expect(worker.fetch).toHaveBeenCalledTimes(1);
  });

  it("serializes concurrent shell cache writes and prevents expired cleanup from deleting a fresher shell", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T12:00:00.000Z"));

    const entries = new Map<string, Response>();
    let firstMatchEnteredResolve!: () => void;
    const firstMatchEntered = new Promise<void>((resolve) => {
      firstMatchEnteredResolve = resolve;
    });
    let releaseFirstMatch!: () => void;
    const firstMatchGate = new Promise<void>((resolve) => {
      releaseFirstMatch = resolve;
    });
    let matchCount = 0;
    const store = {
      entries,
      match: vi.fn(async (key: string) => {
        matchCount += 1;
        if (matchCount === 1) {
          firstMatchEnteredResolve();
          await firstMatchGate;
        }
        return entries.get(key)?.clone();
      }),
      put: vi.fn(async (key: string, value: Response) => {
        entries.set(key, value.clone());
      }),
      delete: vi.fn(async (key: string) => entries.delete(key)),
    };
    const cachesApi = {
      open: vi.fn(async () => store),
      keys: vi.fn(async () => ["ya-nav-shell-v1:/"]),
      delete: vi.fn(async () => true),
    };

    let fetchCount = 0;
    const worker = loadServiceWorker({
      cachesApi,
      fetchImpl: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Response(RECOVERY_SHELL_HTML, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return new Response(RECOVERY_SHELL_V2_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    });

    // Older nav starts at t=0 and pauses inside its cache.match().
    const olderPending = dispatchNavigate(worker, "https://example.test/inbox");
    await firstMatchEntered;

    // Newer nav starts at t=1000ms and queues its cache write behind the first.
    vi.setSystemTime(new Date("2026-11-28T12:00:01.000Z"));
    const newerPending = dispatchNavigate(
      worker,
      "https://example.test/projects",
    );

    releaseFirstMatch();
    await Promise.all([olderPending, newerPending]);

    expect(
      entries.get("https://example.test/")?.headers.get("x-ya-shell-build"),
    ).toBe("fedcba9876543210");

    // Now test expired cleanup vs concurrent fresh write: jump past 24h expiry,
    // pause the queued cleanup right before it enters store.match(), write a
    // fresh shell in the meantime, then let cleanup run and verify it skips delete.
    vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
    let cleanupMatchEnteredResolve!: () => void;
    const cleanupMatchEntered = new Promise<void>((resolve) => {
      cleanupMatchEnteredResolve = resolve;
    });
    let releaseCleanupMatch!: () => void;
    const cleanupMatchGate = new Promise<void>((resolve) => {
      releaseCleanupMatch = resolve;
    });
    let phase2MatchCount = 0;
    store.match.mockImplementation(async (key: string) => {
      phase2MatchCount += 1;
      // 1st match: matchFreshAppShellBounded reads the expired entry.
      if (phase2MatchCount === 1) {
        return entries.get(key)?.clone();
      }
      // 2nd match: deleteExpiredAppShellIfUnchanged re-reads inside queue;
      // pause it, inject a newer fresh entry directly (simulating a fresh
      // write completing before cleanup runs), then resume cleanup.
      if (phase2MatchCount === 2) {
        cleanupMatchEnteredResolve();
        await cleanupMatchGate;
      }
      return entries.get(key)?.clone();
    });

    worker.fetch.mockRejectedValueOnce(new Error("offline"));
    worker.fetch.mockRejectedValueOnce(new Error("offline"));
    const expiredNav = dispatchNavigate(worker, "https://example.test/inbox");
    await cleanupMatchEntered;

    // Simulate a fresh shell written at current time before cleanup checks.
    entries.set(
      "https://example.test/",
      new Response(RECOVERY_SHELL_HTML, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "X-YA-Shell-Cached-At": String(Date.now()),
          "X-YA-Shell-Started-At": String(Date.now()),
          "X-YA-Shell-Build": "abcdef0123456789",
        },
      }),
    );

    releaseCleanupMatch();
    await expiredNav;

    // Fresh shell must survive — expired cleanup must NOT delete it!
    expect(entries.has("https://example.test/")).toBe(true);
    expect(
      entries.get("https://example.test/")?.headers.get("x-ya-shell-build"),
    ).toBe("abcdef0123456789");
  });

  it("orders overlapping writes by in-worker sequence on same-ms ties and wall-clock rollbacks", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T12:00:00.000Z"));

    // Case 1: same-millisecond start time; newer nav finishes first, older finishes second.
    let releaseOlderTie!: () => void;
    const olderTieGate = new Promise<void>((resolve) => {
      releaseOlderTie = resolve;
    });
    let call = 0;
    const tieWorker = loadServiceWorker({
      fetchImpl: async () => {
        call += 1;
        if (call === 1) {
          await olderTieGate;
          return new Response(RECOVERY_SHELL_HTML, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return new Response(RECOVERY_SHELL_V2_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    });

    const olderTieNav = dispatchNavigate(
      tieWorker,
      "https://example.test/inbox",
    );
    const newerTieNav = dispatchNavigate(
      tieWorker,
      "https://example.test/projects",
    );
    await newerTieNav;
    releaseOlderTie();
    await olderTieNav;
    expect(
      tieWorker.mockCaches.stores
        .get("ya-nav-shell-v1:/")
        ?.entries.get("https://example.test/")
        ?.headers.get("x-ya-shell-build"),
    ).toBe("fedcba9876543210");

    // Case 2: wall clock steps backward between older and newer nav (both orders).
    let releaseOlderRollback!: () => void;
    const olderRollbackGate = new Promise<void>((resolve) => {
      releaseOlderRollback = resolve;
    });
    let rollbackCall = 0;
    const rollbackWorker = loadServiceWorker({
      fetchImpl: async () => {
        rollbackCall += 1;
        if (rollbackCall === 1) {
          await olderRollbackGate;
          return new Response(RECOVERY_SHELL_HTML, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return new Response(RECOVERY_SHELL_V2_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    });

    // Older starts at 12:00:00, then wall clock jumps back 60s before newer starts.
    const olderRbNav = dispatchNavigate(
      rollbackWorker,
      "https://example.test/inbox",
    );
    vi.setSystemTime(new Date("2026-11-28T11:59:00.000Z"));
    const newerRbNav = dispatchNavigate(
      rollbackWorker,
      "https://example.test/projects",
    );
    await newerRbNav;
    releaseOlderRollback();
    await olderRbNav;
    expect(
      rollbackWorker.mockCaches.stores
        .get("ya-nav-shell-v1:/")
        ?.entries.get("https://example.test/")
        ?.headers.get("x-ya-shell-build"),
    ).toBe("fedcba9876543210");

    // And when older finishes FIRST and newer finishes SECOND after a clock rollback,
    // newer (higher navSeq, earlier wall clock) must still overwrite older!
    vi.setSystemTime(new Date("2026-11-28T12:05:00.000Z"));
    const rollbackWorker2 = loadServiceWorker({
      fetchImpl: async (req) => {
        const pathname = new URL((req as { url: string }).url).pathname;
        return new Response(
          pathname === "/inbox" ? RECOVERY_SHELL_HTML : RECOVERY_SHELL_V2_HTML,
          {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        );
      },
    });
    await dispatchNavigate(rollbackWorker2, "https://example.test/inbox");
    vi.setSystemTime(new Date("2026-11-28T12:04:00.000Z"));
    await dispatchNavigate(rollbackWorker2, "https://example.test/projects");
    expect(
      rollbackWorker2.mockCaches.stores
        .get("ya-nav-shell-v1:/")
        ?.entries.get("https://example.test/")
        ?.headers.get("x-ya-shell-build"),
    ).toBe("fedcba9876543210");
  });
});
