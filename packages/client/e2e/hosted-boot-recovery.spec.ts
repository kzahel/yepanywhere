import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, getRemotePreviewPort, test } from "./fixtures.js";

test.use({ draftSessionIds: [] });
test.use({ serviceWorkers: "block" });

function remoteBaseUrl(): string {
  return `http://localhost:${getRemotePreviewPort()}`;
}

test.describe("hosted boot shell and stale-entrypoint recovery", () => {
  for (const mode of ["404", "html-fallback"] as const) {
    test(`recovers once from expired static base chunk (${mode}) with zero CSP errors`, async ({
      page,
    }) => {
      const origin = remoteBaseUrl();
      const cspErrors: string[] = [];
      page.on("console", (msg) => {
        if (
          msg.type() === "error" &&
          /content security policy/i.test(msg.text())
        ) {
          cspErrors.push(msg.text());
        }
      });

      const docRequests: string[] = [];
      let expiredBaseHits = 0;

      await page.route(`${origin}/**`, async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (req.isNavigationRequest()) {
          docRequests.push(req.url());
          return route.continue();
        }
        // Fail the static base-*.js dependency only while the page has not yet
        // reloaded with __ya_reload (simulating an old cached HTML pointing at
        // an expired bundle before fresh HTML arrives).
        const hasRecovered = docRequests.some((u) =>
          new URL(u).searchParams.has("__ya_reload"),
        );
        if (!hasRecovered && /^\/assets\/base-[^/]+\.js$/u.test(url.pathname)) {
          expiredBaseHits += 1;
          if (mode === "404") {
            return route.fulfill({
              status: 404,
              contentType: "text/html; charset=utf-8",
              body: "<!doctype html><title>Not Found</title>Asset not found.",
            });
          }
          return route.fulfill({
            status: 200,
            contentType: "text/html; charset=utf-8",
            body: "<!doctype html><html><body>SPA fallback</body></html>",
          });
        }
        return route.continue();
      });

      await page.goto(`${origin}/login?from=boot-test#frag`, {
        waitUntil: "commit",
      });

      await expect
        .poll(() =>
          page.evaluate(() =>
            document.documentElement.getAttribute("data-ya-boot"),
          ),
        )
        .toBe("mounted");

      // Should have hit the broken asset once and performed exactly one
      // automatic __ya_reload recovery.
      expect(expiredBaseHits).toBeGreaterThanOrEqual(1);
      const reloadRequests = docRequests.filter((u) =>
        new URL(u).searchParams.has("__ya_reload"),
      );
      expect(reloadRequests).toHaveLength(1);

      // Route, query, and hash are preserved, and __ya_reload is stripped after
      // React commits.
      await expect
        .poll(() => page.evaluate(() => window.location.href))
        .toBe(`${origin}/login?from=boot-test#frag`);

      expect(cspErrors).toEqual([]);
    });
  }

  test("stops without looping on persistent failure and recovers on manual Reload click", async ({
    page,
  }) => {
    const origin = remoteBaseUrl();
    const docRequests: string[] = [];
    let keepBroken = true;

    await page.route(`${origin}/**`, async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (req.isNavigationRequest()) {
        docRequests.push(req.url());
        return route.continue();
      }
      if (keepBroken && /^\/assets\/base-[^/]+\.js$/u.test(url.pathname)) {
        return route.fulfill({
          status: 404,
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html>Asset not found.",
        });
      }
      return route.continue();
    });

    await page.goto(`${origin}/login?case=persistent`, {
      waitUntil: "commit",
    });

    const recovery = page.locator("#yep-boot-recovery");
    await expect(recovery).toBeVisible();
    await expect(recovery).toContainText("Couldn't load Yep Anywhere");

    // Only one automatic reload should have occurred (initial + 1 auto retry).
    const autoReloads = docRequests.filter((u) =>
      new URL(u).searchParams.has("__ya_reload"),
    );
    expect(autoReloads).toHaveLength(1);

    // Once assets are available again, clicking Reload recovers cleanly.
    keepBroken = false;
    await page.locator('button[data-ya-boot-reload="card"]').click();

    await expect
      .poll(() =>
        page.evaluate(() =>
          document.documentElement.getAttribute("data-ya-boot"),
        ),
      )
      .toBe("mounted");
    await expect(page.locator("#yep-boot-recovery")).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => window.location.search))
      .toBe("?case=persistent");
  });

  test("paints boot shell and typeable preboot composer while external CSS is stalled", async ({
    page,
  }) => {
    const origin = remoteBaseUrl();
    let releaseCss!: () => void;
    const cssGate = new Promise<void>((resolve) => {
      releaseCss = resolve;
    });
    let cssHeld = false;

    await page.route(`${origin}/assets/*.css`, async (route) => {
      cssHeld = true;
      await cssGate;
      await route.continue();
    });

    try {
      await page.goto(`${origin}/new-session`, { waitUntil: "commit" });
      const preboot = page.locator("#yep-preboot-composer textarea");
      await expect(preboot).toBeFocused();
      expect(cssHeld).toBe(true);

      // While CSS is still stalled, sequential typing works immediately and
      // React has not rendered unstyled content yet.
      let typed = "";
      for (const ch of "typing while css stalled") {
        await page.keyboard.type(ch);
        typed += ch;
        await expect(preboot).toHaveValue(typed, { timeout: 100 });
      }
      expect(
        await page.evaluate(() =>
          document.documentElement.getAttribute("data-ya-boot"),
        ),
      ).toBeNull();
    } finally {
      releaseCss();
    }

    await expect
      .poll(() =>
        page.evaluate(() =>
          document.documentElement.getAttribute("data-ya-boot"),
        ),
      )
      .toBe("mounted");
    const cssMedia = await page.evaluate(() =>
      Array.from(document.querySelectorAll("link[data-ya-app-css]")).map(
        (el) => (el as HTMLLinkElement).media,
      ),
    );
    expect(cssMedia.length).toBeGreaterThan(0);
    expect(cssMedia.every((m) => m === "all")).toBe(true);
  });

  test("does not interrupt active typing or IME composition on boot failure and keeps draft on Reload", async ({
    page,
  }) => {
    const origin = remoteBaseUrl();
    let failEntry!: () => void;
    const entryGate = new Promise<void>((resolve) => {
      failEntry = resolve;
    });
    let shouldFail = true;
    const docRequests: string[] = [];

    await page.route(`${origin}/**`, async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (req.isNavigationRequest()) {
        docRequests.push(req.url());
        return route.continue();
      }
      if (shouldFail && /^\/assets\/base-[^/]+\.js$/u.test(url.pathname)) {
        await entryGate;
        return route.fulfill({
          status: 404,
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html>Asset not found.",
        });
      }
      return route.continue();
    });

    await page.goto(`${origin}/new-session`, { waitUntil: "commit" });
    const preboot = page.locator("#yep-preboot-composer textarea");
    await expect(preboot).toBeFocused();

    // User types sequentially before the entry script fails.
    let typed = "";
    for (const ch of "draft before error") {
      await page.keyboard.type(ch);
      typed += ch;
      await expect(preboot).toHaveValue(typed, { timeout: 100 });
    }

    // Trigger definitive entry failure while the user has edited the composer.
    failEntry();

    // Must NOT auto-reload or remove the textarea; must show inline Reload.
    const inlineReload = page.locator('button[data-ya-boot-reload="inline"]');
    await expect(inlineReload).toBeVisible();
    await expect(preboot).toHaveValue("draft before error");
    expect(docRequests).toHaveLength(1);

    // User can still keep typing even after the failure notice appears.
    await preboot.focus();
    await page.keyboard.type("!");
    await expect(preboot).toHaveValue("draft before error!");

    // Clicking the inline Reload button reloads cleanly and keeps the draft.
    shouldFail = false;
    await inlineReload.click();

    await expect
      .poll(() =>
        page.evaluate(() =>
          document.documentElement.getAttribute("data-ya-boot"),
        ),
      )
      .toBe("mounted");
    // On unauthenticated hosted /new-session, the composer retires to sessionStorage
    // while redirecting to /login; verify the stashed draft was preserved intact.
    const preserved = await page.evaluate(() =>
      sessionStorage.getItem("yep-preboot-composer-text"),
    );
    expect(preserved).toBe("draft before error!");
  });

  test("early CSS failure renders recovery UI without waiting on a stalled entry module", async ({
    page,
  }) => {
    const origin = remoteBaseUrl();
    let releaseModule!: () => void;
    const moduleGate = new Promise<void>((resolve) => {
      releaseModule = resolve;
    });

    await page.route(`${origin}/**`, async (route) => {
      const url = new URL(route.request().url());
      if (/^\/assets\/.*\.css$/u.test(url.pathname)) {
        return route.fulfill({ status: 404, body: "missing css" });
      }
      if (/^\/assets\/main-[^/]+\.js$/u.test(url.pathname)) {
        await moduleGate;
        return route.continue();
      }
      return route.continue();
    });

    try {
      // Load with __ya_reload already present so auto-reload is suppressed and
      // early CSS failure must surface #yep-boot-recovery at the body parser
      // checkpoint even though the deferred entry module is still held.
      await page.goto(`${origin}/login?__ya_reload=1`, { waitUntil: "commit" });
      const recovery = page.locator("#yep-boot-recovery");
      await expect(recovery).toBeVisible();
      await expect(recovery).toHaveAttribute(
        "data-ya-boot-reason",
        "css-error",
      );
    } finally {
      releaseModule();
    }
  });

  test("defers React adoption until an active IME composition finishes on /new-session", async ({
    page,
  }) => {
    const origin = remoteBaseUrl();
    let releaseCss!: () => void;
    const cssGate = new Promise<void>((resolve) => {
      releaseCss = resolve;
    });

    await page.route(`${origin}/assets/*.css`, async (route) => {
      await cssGate;
      await route.continue();
    });

    await page.goto(`${origin}/new-session`, { waitUntil: "commit" });
    const preboot = page.locator("#yep-preboot-composer textarea");
    await expect(preboot).toBeFocused();

    // Start a real IME composition while external CSS is still held.
    await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>(
        "#yep-preboot-composer textarea",
      )!;
      ta.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
      ta.value = "にほ";
      ta.dispatchEvent(
        new CompositionEvent("compositionupdate", { data: "にほ" }),
      );
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Release CSS so the app is ready to mount while IME composition is active.
    releaseCss();
    await page.waitForTimeout(250);

    // Preboot textarea MUST stay mounted and focused until compositionend!
    await expect(preboot).toBeFocused();
    expect(
      await page.evaluate(() =>
        document.documentElement.getAttribute("data-ya-boot"),
      ),
    ).toBeNull();

    // Finish IME composition with the committed text.
    await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>(
        "#yep-preboot-composer textarea",
      )!;
      ta.value = "日本";
      ta.dispatchEvent(
        new CompositionEvent("compositionend", { data: "日本" }),
      );
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await expect
      .poll(() =>
        page.evaluate(() =>
          document.documentElement.getAttribute("data-ya-boot"),
        ),
      )
      .toBe("mounted");
    const stashed = await page.evaluate(() =>
      sessionStorage.getItem("yep-preboot-composer-text"),
    );
    expect(stashed).toBe("日本");
  });

  test("preserves __ya_share query param and history.state when cleaning __ya_reload before router mount", async ({
    page,
  }) => {
    const origin = remoteBaseUrl();
    await page.addInitScript(() => {
      if (window.location.search.includes("__ya_reload=")) {
        window.history.replaceState(
          { preservedFromBoot: "ok" },
          "",
          window.location.href,
        );
      }
    });

    await page.goto(`${origin}/login?__ya_share=share123&__ya_reload=999`, {
      waitUntil: "commit",
    });

    await expect
      .poll(() =>
        page.evaluate(() =>
          document.documentElement.getAttribute("data-ya-boot"),
        ),
      )
      .toBe("mounted");

    const state = await page.evaluate(() => ({
      search: window.location.search,
      historyState: window.history.state,
    }));
    expect(state.search).toBe("?__ya_share=share123");
    expect(state.historyState).toMatchObject({ preservedFromBoot: "ok" });
  });
});

test.describe("service worker navigation resilience", () => {
  test.use({ serviceWorkers: "allow" });

  test("serves verified cached SPA shell within timeout when real SW navigation stalls and excludes /design", async ({
    page,
  }) => {
    const upstreamOrigin = remoteBaseUrl();
    let stallNewSession = false;
    let stalledNetworkHits = 0;
    const pendingRes: Array<() => void> = [];

    // Lightweight reverse proxy to the built remote preview so Chromium's real
    // Service Worker and navigationPreload hit a controllable HTTP socket.
    const proxy = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (stallNewSession && reqUrl.pathname === "/new-session") {
        stalledNetworkHits += 1;
        let finished = false;
        const close = () => {
          if (finished) return;
          finished = true;
          try {
            res.destroy();
          } catch {
            // already closed
          }
        };
        pendingRes.push(close);
        req.on("close", close);
        return;
      }
      void fetch(`${upstreamOrigin}${reqUrl.pathname}${reqUrl.search}`, {
        method: req.method,
        redirect: "manual",
      })
        .then(async (upstream) => {
          const headers: Record<string, string> = {};
          upstream.headers.forEach((value, key) => {
            if (key.toLowerCase() === "content-encoding") return;
            headers[key] = value;
          });
          const body = Buffer.from(await upstream.arrayBuffer());
          headers["content-length"] = String(body.byteLength);
          res.writeHead(upstream.status, headers);
          res.end(body);
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
    });

    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const proxyOrigin = `http://localhost:${(proxy.address() as AddressInfo).port}`;

    try {
      // 1. Register sw.js on our proxy origin and wait until it controls the page.
      await page.goto(`${proxyOrigin}/new-session`, { waitUntil: "load" });
      await expect
        .poll(() =>
          page.evaluate(async () => {
            const reg = await navigator.serviceWorker.ready;
            return Boolean(reg.active && navigator.serviceWorker.controller);
          }),
        )
        .toBe(true);

      // 2. Visit /design.html while controlled — must NOT enter the scope shell cache.
      await page.goto(`${proxyOrigin}/design.html`, { waitUntil: "load" });
      expect(
        await page.evaluate(async () => {
          const cache = await caches.open("ya-nav-shell-v1:/");
          return (await cache.keys()).length;
        }),
      ).toBe(0);

      // 3. Visit /inbox while controlled so sw.js caches the verified SPA shell.
      await page.goto(`${proxyOrigin}/inbox`, { waitUntil: "load" });
      await expect
        .poll(() =>
          page.evaluate(async () => {
            const cache = await caches.open("ya-nav-shell-v1:/");
            return (await cache.keys()).length;
          }),
        )
        .toBe(1);

      // 4. Stall /new-session at the real HTTP socket; sw.js must time out at
      // ~3.5s, serve the cached SPA shell with X-YA-Shell-Fallback=cache, and
      // mount cleanly well within the 5s ceiling.
      stallNewSession = true;
      const start = Date.now();
      const response = await page.goto(`${proxyOrigin}/new-session`, {
        waitUntil: "domcontentloaded",
      });
      const elapsedMs = Date.now() - start;

      expect(stalledNetworkHits).toBeGreaterThanOrEqual(1);
      expect(response?.headers()["x-ya-shell-fallback"]).toBe("cache");
      expect(elapsedMs).toBeGreaterThanOrEqual(3000);
      expect(elapsedMs).toBeLessThan(5500);
      await expect
        .poll(() =>
          page.evaluate(() =>
            document.documentElement.getAttribute("data-ya-boot"),
          ),
        )
        .toBe("mounted");
    } finally {
      for (const close of pendingRes) close();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});
