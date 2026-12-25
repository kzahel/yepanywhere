/** The access query a view link carries; YA keeps it out of the bar. */
export const ACCESS_QUERY = "ya_access";

function validProjectPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 8192 &&
    !/^(?:[\\/]|[a-zA-Z]:)/.test(path) &&
    Array.from(path).every(
      (character) => character.charCodeAt(0) >= 32 && character !== "\\",
    ) &&
    !path.split("/").includes("..")
  );
}

/** A path's directories as crumbs, each ending in "/", then its last segment. */
export function locationCrumbs(pathname: string) {
  const segments = pathname.split("/").filter(Boolean);
  return segments.map((segment, index) => {
    const last = index === segments.length - 1;
    const path = `/${segments.slice(0, index + 1).join("/")}`;
    let label = segment;
    try {
      label = decodeURIComponent(segment);
    } catch {
      // A malformed escape shows as written.
    }
    return {
      label,
      path: last && !pathname.endsWith("/") ? path : `${path}/`,
      current: last,
    };
  });
}

/**
 * The shown page under another host's link to the same app, keeping that
 * link's access. Only a host swap maps a page: when the link's entry differs
 * from the view's, the paths are not known to correspond, so the link stays
 * at its entry.
 */
export function framePageLink(link: string, viewUrl: string, page: URL | null) {
  const target = new URL(link, window.location.href);
  if (
    !page ||
    target.pathname !== new URL(viewUrl, window.location.href).pathname
  )
    return target.href;
  const access = target.searchParams.get(ACCESS_QUERY);
  target.pathname = page.pathname;
  target.search = page.search;
  if (access) target.searchParams.set(ACCESS_QUERY, access);
  target.hash = page.hash;
  return target.href;
}

/** A project directory the frame serves, and the project file it shows. */
export interface ProjectAppRepoLocation {
  root: URL;
  path: string;
}

/** What an app's page may post; every field is the page's own claim. */
export interface ProjectAppFrameMessage {
  type?: unknown;
  href?: unknown;
  projectRoot?: unknown;
  projectPath?: unknown;
  path?: unknown;
  quote?: unknown;
}

/** The composer text for a page's comment, or null when it is malformed. */
export function appCommentText({
  path,
  quote,
}: ProjectAppFrameMessage): string | null {
  if (typeof path !== "string" || !validProjectPath(path)) return null;
  if (
    quote !== undefined &&
    (typeof quote !== "string" || quote.length > 100_000)
  )
    return null;
  return `${path}\n\n${quote ? `> ${quote.replace(/\n/g, "\n> ")}\n\n` : ""}`;
}

/** The page a frame reports, or null unless it is on the frame's own origin. */
export function reportedPage(href: string, origin: string): URL | null {
  let page: URL;
  try {
    page = new URL(href);
  } catch {
    return null;
  }
  if (page.origin !== origin) return null;
  page.searchParams.delete(ACCESS_QUERY);
  return page;
}

/** Where a reported page sits in the project, when its claim holds together. */
export function reportedRepoLocation(
  { projectRoot, projectPath }: ProjectAppFrameMessage,
  page: URL,
): ProjectAppRepoLocation | null {
  if (
    typeof projectRoot !== "string" ||
    typeof projectPath !== "string" ||
    !validProjectPath(projectPath)
  )
    return null;
  try {
    const root = new URL(projectRoot, page);
    return root.origin === page.origin &&
      root.pathname.endsWith("/") &&
      page.pathname.startsWith(root.pathname)
      ? { root, path: projectPath }
      : null;
  } catch {
    return null;
  }
}

/** The project path a crumb stands for, or null outside the project's root. */
export function crumbProjectPath(
  crumb: ReturnType<typeof locationCrumbs>[number],
  { root, path: shownPath }: ProjectAppRepoLocation,
): string | null {
  let path = shownPath;
  if (!crumb.current) {
    try {
      path = decodeURIComponent(crumb.path.slice(root.pathname.length));
    } catch {
      return null;
    }
  }
  return crumb.path.startsWith(root.pathname) && validProjectPath(path)
    ? path
    : null;
}
