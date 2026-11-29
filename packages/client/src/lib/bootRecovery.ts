/**
 * Bridge between the inline pre-boot recovery script (`preboot/boot-recovery.js`)
 * and the React client entrypoints.
 */

import {
  FRONTEND_RELOAD_QUERY_PARAM,
  getFrontendReloadCleanupUrl,
} from "./frontendReload";

let bootReloadToken: string | null | undefined;

export function getBootReloadToken(): string | null {
  if (bootReloadToken !== undefined) return bootReloadToken;
  return new URLSearchParams(window.location.search).get(
    FRONTEND_RELOAD_QUERY_PARAM,
  );
}

export interface YaBootGlobal {
  onBodyReady: () => void;
  markMounted: () => void;
  reportError: (reason?: string) => void;
  waitForAppCss: () => Promise<void>;
  waitForComposerIdle: () => Promise<void>;
  noteComposerActivity: (info: {
    composing?: boolean;
    edited?: boolean;
  }) => void;
}

declare global {
  interface Window {
    __yaBoot?: YaBootGlobal;
  }
}

export function markBootMounted(): void {
  window.__yaBoot?.markMounted();
}

/**
 * Reports an entry boot failure to the inline recovery watchdog when present.
 * Returns true if the watchdog handled it; false when absent (e.g. vite dev)
 * so callers can preserve the original error diagnostic.
 */
export function reportBootError(reason: string): boolean {
  if (!window.__yaBoot) return false;
  window.__yaBoot.reportError(reason);
  return true;
}

export function waitForAppCss(): Promise<void> {
  return window.__yaBoot?.waitForAppCss() ?? Promise.resolve();
}

export function waitForComposerIdle(): Promise<void> {
  return window.__yaBoot?.waitForComposerIdle() ?? Promise.resolve();
}

export function isAppCssLoadError(error: unknown): boolean {
  return error instanceof Error && error.name === "AppCssLoadError";
}

/**
 * Single owner for stripping `__ya_reload` before BrowserRouter mounts.
 * Preserves `history.state` and other query params (such as `__ya_share`)
 * without triggering a mid-mount router navigation that would cancel route
 * effects. The inline watchdog keeps `startedWithReloadParam` from <head>
 * parse time until React commits, so stripping here cannot cause a reload loop.
 */
export function cleanupReloadQueryParamBeforeRouter(): void {
  // Lazy routes can restore their reload intent after the URL is cleaned.
  bootReloadToken = getBootReloadToken();
  const cleanupUrl = getFrontendReloadCleanupUrl(window.location.href);
  if (!cleanupUrl) return;
  window.history.replaceState(window.history.state, "", cleanupUrl);
}
