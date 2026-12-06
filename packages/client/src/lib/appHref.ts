function routerBasename(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

/** Builds whose router keeps the app route in the URL hash. */
const HASH_ROUTING = import.meta.env.VITE_HASH_ROUTING === true;

function toBrowserPath(routerPath: string, baseUrl: string): string {
  const path = routerPath.startsWith("/") ? routerPath : `/${routerPath}`;
  return `${routerBasename(baseUrl)}${path}`;
}

/**
 * Convert a React Router app path into a browser URL for raw href/window.open.
 * React Router adds basename (or the hash) for <Link>/navigate, but raw
 * browser APIs do not. A hash-routed build keeps the route after `#/`, so a
 * new tab loads the same document rather than a path the host may not serve.
 */
export function toBrowserAppHref(
  routerPath: string,
  baseUrl = import.meta.env.BASE_URL,
  hashRouting = HASH_ROUTING,
): string {
  if (!hashRouting) return toBrowserPath(routerPath, baseUrl);
  const path = routerPath.startsWith("/") ? routerPath : `/${routerPath}`;
  return `${routerBasename(baseUrl)}/#${path}`;
}

/** Convert an asset relative to Vite's application base into a browser URL. */
export function toBrowserAssetHref(
  assetPath: string,
  baseUrl = import.meta.env.BASE_URL,
): string {
  return `${routerBasename(baseUrl)}/${assetPath.replace(/^\/+/, "")}`;
}

export function isBrowserAppRoutePath(
  pathname: string,
  routerPath: string,
  baseUrl = import.meta.env.BASE_URL,
): boolean {
  const browserPath = toBrowserPath(routerPath, baseUrl);
  return pathname === browserPath || pathname.startsWith(`${browserPath}/`);
}
