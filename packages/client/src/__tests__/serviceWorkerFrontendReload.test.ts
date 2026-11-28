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
});
