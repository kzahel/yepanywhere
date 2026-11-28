// Pre-boot shell promotion and single-shot recovery for built entry HTML.
//
// Inlined into <head> before external stylesheets by vite-plugin-boot-recovery.ts
// (production builds only, hashed by vite-plugin-csp.ts). Runs before any
// stylesheet or module script can stall, promotes non-render-blocking app CSS,
// watches for entry script/CSS failures or post-visibility boot timeouts, and
// performs at most one state-preserving __ya_reload recovery without ever
// interrupting active /new-session typing or IME composition.

(() => {
  const RELOAD_PARAM = "__ya_reload";
  const RECOVERY_STORAGE_KEY = "yep-boot-recovery-v1";
  const RECOVERY_COOLDOWN_MS = 60000;
  const BOOT_TIMEOUT_MS = 10000;
  const ACTIVE_TYPING_WINDOW_MS = 5000;

  let mounted = false;
  let failed = false;
  let bodyReady = false;
  let pendingRecoveryReason = null;
  let timeoutId = null;
  let isComposing = false;
  let lastInputAt = 0;
  let userEditedComposer = false;
  let composerIdleResolvers = [];

  let cssFailed = false;
  let cssSettled = false;
  let loadedCssCount = 0;
  const loadedCssLinks = new WeakSet();
  let resolveCssReady = () => undefined;
  let rejectCssReady = () => undefined;

  const cssReadyPromise = new Promise((resolve, reject) => {
    resolveCssReady = resolve;
    rejectCssReady = reject;
  });
  // Avoid unhandledrejection warnings if CSS fails before entry JS awaits it.
  cssReadyPromise.catch(() => undefined);

  function readExpectedCssCount() {
    const meta = document.querySelector('meta[name="ya-app-css-count"]');
    const parsed = meta
      ? Number.parseInt(meta.getAttribute("content") || "0", 10)
      : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  const expectedCssCount = readExpectedCssCount();

  function hasReloadParam() {
    try {
      return new URL(location.href).searchParams.has(RELOAD_PARAM);
    } catch {
      return false;
    }
  }

  // Capture initial __ya_reload presence at <head> parse time so stripping the
  // query param right before BrowserRouter mounts never weakens the loop guard
  // if React fails before its first commit.
  const startedWithReloadParam = hasReloadParam();

  function getRouteKey() {
    try {
      const url = new URL(location.href);
      url.searchParams.delete(RELOAD_PARAM);
      return url.pathname + url.search;
    } catch {
      return location.pathname;
    }
  }

  function buildReloadUrl() {
    try {
      const url = new URL(location.href);
      url.searchParams.set(RELOAD_PARAM, String(Date.now()));
      return url.toString();
    } catch {
      return location.href;
    }
  }

  function readRecentRecovery(routeKey) {
    try {
      const raw = sessionStorage.getItem(RECOVERY_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        parsed.routeKey !== routeKey ||
        typeof parsed.at !== "number"
      ) {
        return null;
      }
      if (Date.now() - parsed.at > RECOVERY_COOLDOWN_MS) {
        sessionStorage.removeItem(RECOVERY_STORAGE_KEY);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function recordRecovery(routeKey) {
    try {
      sessionStorage.setItem(
        RECOVERY_STORAGE_KEY,
        JSON.stringify({ routeKey, at: Date.now() }),
      );
    } catch {
      // Storage unavailable: startedWithReloadParam still prevents loops.
    }
  }

  function clearRecoveryRecord() {
    try {
      sessionStorage.removeItem(RECOVERY_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  function getPrebootOverlay() {
    return document.getElementById("yep-preboot-composer");
  }

  function isUserTypingOrComposing() {
    if (isComposing || userEditedComposer) return true;
    if (lastInputAt > 0 && Date.now() - lastInputAt < ACTIVE_TYPING_WINDOW_MS) {
      return true;
    }
    const overlay = getPrebootOverlay();
    const textarea = overlay ? overlay.querySelector("textarea") : null;
    return Boolean(textarea && textarea.dataset.prebootEdited === "true");
  }

  function setBootShellStatus(text) {
    const label = document.querySelector(
      "#yep-boot-shell [data-ya-boot-label]",
    );
    if (label) label.textContent = text;
  }

  function clearWatchdogTimer() {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
  }

  function armWatchdogTimer() {
    clearWatchdogTimer();
    if (mounted || failed) return;
    if (document.visibilityState === "hidden") return;
    timeoutId = setTimeout(() => {
      timeoutId = null;
      handleBootFailure("timeout", false);
    }, BOOT_TIMEOUT_MS);
  }

  function reasonMessage(reason) {
    if (navigator.onLine === false) {
      return "You appear to be offline. Check your connection and try reloading.";
    }
    if (reason === "timeout") {
      return "Loading is taking longer than expected. Reload to try a fresh connection.";
    }
    return "This tab may be using an older app version or a required file failed to load.";
  }

  function triggerManualReload() {
    clearRecoveryRecord();
    setBootShellStatus("Reloading…");
    location.replace(buildReloadUrl());
  }

  function flushComposerIdleResolvers() {
    if (isComposing || composerIdleResolvers.length === 0) return;
    const resolvers = composerIdleResolvers;
    composerIdleResolvers = [];
    // Wait one microtask/frame tick after compositionend so the browser's
    // final post-composition input event persists into prebootComposer's stash
    // before React adopts the textarea.
    queueMicrotask(() => {
      if (isComposing) {
        composerIdleResolvers.push(...resolvers);
        return;
      }
      for (const resolve of resolvers) resolve();
    });
  }

  function renderRecoveryUi(reason) {
    if (mounted) return;
    if (!bodyReady) {
      pendingRecoveryReason = reason;
      return;
    }
    pendingRecoveryReason = null;

    const overlay = getPrebootOverlay();
    if (overlay && isUserTypingOrComposing()) {
      // Never remove or navigate away from a textarea while the user has
      // typed or is composing; surface an inline non-destructive Reload button.
      const status = overlay.querySelector('[role="status"]');
      if (status) {
        status.textContent = "";
        const note = document.createElement("span");
        note.textContent =
          navigator.onLine === false
            ? "Offline — draft kept. "
            : "Still couldn't load app — draft kept. ";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.setAttribute("data-ya-boot-reload", "inline");
        btn.textContent = "Reload";
        btn.addEventListener("click", triggerManualReload);
        status.append(note, btn);
      }
      return;
    }

    if (overlay) {
      overlay.remove();
    }

    const existing = document.getElementById("yep-boot-recovery");
    if (existing) existing.remove();

    const container = document.createElement("div");
    container.id = "yep-boot-recovery";
    container.setAttribute("role", "alert");
    container.setAttribute("data-ya-boot-reason", reason);

    const card = document.createElement("div");
    card.setAttribute("data-ya-boot-card", "");

    const heading = document.createElement("h1");
    heading.textContent = "Couldn't load Yep Anywhere";

    const body = document.createElement("p");
    body.textContent = reasonMessage(reason);

    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("data-ya-boot-reload", "card");
    button.textContent = "Reload";
    button.addEventListener("click", triggerManualReload);

    card.append(heading, body, button);
    container.append(card);

    const root = document.getElementById("root");
    if (root) {
      root.replaceChildren(container);
    } else if (document.body) {
      document.body.append(container);
    }
  }

  function handleBootFailure(reason, isDefinitive) {
    if (mounted || failed) return;
    clearWatchdogTimer();

    if (isUserTypingOrComposing()) {
      failed = true;
      renderRecoveryUi(reason);
      return;
    }

    const routeKey = getRouteKey();
    const canAutoReload =
      navigator.onLine !== false &&
      !startedWithReloadParam &&
      !hasReloadParam() &&
      !readRecentRecovery(routeKey);

    if (canAutoReload) {
      failed = true;
      recordRecovery(routeKey);
      setBootShellStatus(
        isDefinitive ? "Updating Yep Anywhere…" : "Reconnecting…",
      );
      location.replace(buildReloadUrl());
      return;
    }

    failed = true;
    renderRecoveryUi(reason);
  }

  // ---- Non-render-blocking app stylesheet promotion ----
  // Track genuine captured load/error events for the finite build-emitted
  // entry stylesheets instead of assuming link.sheet means completion.
  function maybeResolveCssReady() {
    if (cssSettled || cssFailed) return;
    if (expectedCssCount === 0) {
      cssSettled = true;
      resolveCssReady();
      return;
    }
    if (loadedCssCount >= expectedCssCount) {
      cssSettled = true;
      resolveCssReady();
    }
  }

  function markCssLinkLoaded(link) {
    if (loadedCssLinks.has(link)) return;
    loadedCssLinks.add(link);
    link.media = "all";
    link.dataset.yaCssLoaded = "1";
    loadedCssCount += 1;
    maybeResolveCssReady();
  }

  function markCssLinkFailed() {
    if (cssSettled || cssFailed) return;
    cssFailed = true;
    cssSettled = true;
    const err = new Error("App stylesheet failed to load");
    err.name = "AppCssLoadError";
    rejectCssReady(err);
    handleBootFailure("css-error", true);
  }

  function onCaptureLoad(event) {
    const target = event.target;
    if (
      target &&
      target.tagName === "LINK" &&
      target.hasAttribute("data-ya-app-css")
    ) {
      markCssLinkLoaded(target);
    }
  }

  function onCaptureError(event) {
    if (mounted) return;
    const target = event.target;
    if (!target || target === window) return;
    if (target.tagName === "LINK" && target.hasAttribute("data-ya-app-css")) {
      markCssLinkFailed();
      return;
    }
    if (target.tagName === "SCRIPT" && target.hasAttribute("data-ya-entry")) {
      handleBootFailure("entry-script-error", true);
    }
  }

  function onVisibilityChange() {
    if (mounted || failed) return;
    if (document.visibilityState === "hidden") {
      clearWatchdogTimer();
    } else {
      armWatchdogTimer();
    }
  }

  function onWindowLoad() {
    // Defensive fallback: if all resources finished and window.load fired,
    // promote any entry stylesheet with a populated sheet.
    if (cssSettled || cssFailed) return;
    const links = document.querySelectorAll("link[data-ya-app-css]");
    for (const link of links) {
      if (!loadedCssLinks.has(link) && link.sheet) {
        markCssLinkLoaded(link);
      }
    }
    if (!cssSettled && !cssFailed && links.length === 0) {
      cssSettled = true;
      resolveCssReady();
    }
  }

  window.addEventListener("load", onCaptureLoad, true);
  window.addEventListener("error", onCaptureError, true);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("load", onWindowLoad, { once: true });

  if (expectedCssCount === 0) {
    cssSettled = true;
    resolveCssReady();
  }
  armWatchdogTimer();

  function cleanupListeners() {
    clearWatchdogTimer();
    window.removeEventListener("load", onCaptureLoad, true);
    window.removeEventListener("error", onCaptureError, true);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  }

  window.__yaBoot = {
    onBodyReady: () => {
      if (bodyReady) return;
      bodyReady = true;
      if (pendingRecoveryReason !== null && !mounted) {
        renderRecoveryUi(pendingRecoveryReason);
      }
    },
    markMounted: () => {
      if (mounted) return;
      mounted = true;
      pendingRecoveryReason = null;
      cleanupListeners();
      document.documentElement.setAttribute("data-ya-boot", "mounted");
      const recovery = document.getElementById("yep-boot-recovery");
      if (recovery) recovery.remove();
    },
    reportError: (reason) => {
      handleBootFailure(reason || "entry-script-error", true);
    },
    waitForAppCss: () => {
      maybeResolveCssReady();
      return cssReadyPromise;
    },
    waitForComposerIdle: () => {
      if (!isComposing) return Promise.resolve();
      return new Promise((resolve) => {
        composerIdleResolvers.push(resolve);
      });
    },
    noteComposerActivity: (info) => {
      if (!info) return;
      if (typeof info.composing === "boolean") {
        isComposing = info.composing;
        if (!isComposing) flushComposerIdleResolvers();
      }
      if (info.edited) {
        userEditedComposer = true;
        lastInputAt = Date.now();
      }
    },
  };
})();
