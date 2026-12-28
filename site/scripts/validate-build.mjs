import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const siteRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distRoot = join(siteRoot, "dist");
const remoteEntry = join(siteRoot, "..", "packages", "client", "remote.html");
const demoEntry = join(siteRoot, "..", "packages", "client", "demo.html");
// Built separately from the Astro site and copied beside it at deployment.
const SEPARATELY_BUILT_ROUTES = ["/remote", "/demo"];
const failures = [];

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map((entry) =>
      entry.isDirectory()
        ? walk(join(directory, entry.name))
        : join(directory, entry.name),
    ),
  );
  return files.flat();
}

async function exists(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function publicPath(file) {
  const outputPath = relative(distRoot, file).split(sep).join("/");
  if (outputPath === "index.html") return "/";
  if (outputPath.endsWith("/index.html")) return `/${outputPath.slice(0, -10)}`;
  return `/${outputPath.replace(/\.html$/, "")}`;
}

async function resolvesToBuildFile(pathname) {
  const normalized = pathname.replace(/^\/+|\/+$/g, "");
  if (!normalized) return exists(join(distRoot, "index.html"));
  if (pathname.endsWith("/"))
    return exists(join(distRoot, normalized, "index.html"));
  return (
    (await exists(join(distRoot, normalized))) ||
    (await exists(join(distRoot, `${normalized}.html`))) ||
    (await exists(join(distRoot, normalized, "index.html")))
  );
}

const htmlFiles = (await walk(distRoot)).filter((file) =>
  file.endsWith(".html"),
);
const astroPages = htmlFiles.filter(
  (file) => !file.endsWith(`${sep}open${sep}index.html`),
);

for (const file of astroPages) {
  const html = await readFile(file, "utf8");
  const route = publicPath(file);

  const expectedCanonical = `https://yepanywhere.com${route}`;
  if (
    !html.includes(`<link rel="canonical" href="${expectedCanonical}">`) &&
    !html.includes(`<link rel="canonical" href="${expectedCanonical}" />`)
  ) {
    failures.push(
      `${route}: canonical URL does not match ${expectedCanonical}`,
    );
  }
  if (!html.includes("static.cloudflareinsights.com/beacon.min.js")) {
    failures.push(`${route}: missing Cloudflare Web Analytics beacon`);
  }

  const hrefs = [...html.matchAll(/\shref=["']([^"']+)["']/g)].map(
    (match) => match[1],
  );
  for (const href of hrefs) {
    if (!href.startsWith("/") || href.startsWith("//")) continue;
    const url = new URL(href, "https://yepanywhere.com");
    if (
      SEPARATELY_BUILT_ROUTES.some(
        (prefix) =>
          url.pathname === prefix || url.pathname.startsWith(`${prefix}/`),
      )
    )
      continue;
    if (!(await resolvesToBuildFile(url.pathname))) {
      failures.push(`${route}: internal link ${href} has no built destination`);
    }
  }
}

for (const requiredRoute of [
  "/features",
  "/docs",
  "/docs/getting-started",
  "/docs/desktop-apps",
  "/privacy",
]) {
  if (!(await resolvesToBuildFile(requiredRoute))) {
    failures.push(`${requiredRoute}: required public route was not built`);
  }
}

const remoteHtml = await readFile(remoteEntry, "utf8");
if (/cloudflareinsights|data-cf-beacon|beacon\.min\.js/i.test(remoteHtml)) {
  failures.push("/remote/: marketing analytics beacon must not be present");
}

const demoHtml = await readFile(demoEntry, "utf8");
if (/cloudflareinsights|data-cf-beacon|beacon\.min\.js/i.test(demoHtml)) {
  failures.push("/demo/: marketing analytics beacon must not be present");
}
// The demo answers every request in the page; its entry names no other origin.
if (/\s(?:src|href)=["'](?:https?:)?\/\//i.test(demoHtml)) {
  failures.push("/demo/: entry document must not load external resources");
}

const privacyHtml = await readFile(join(distRoot, "privacy.html"), "utf8");
if (
  !privacyHtml.includes("Cloudflare Web Analytics") ||
  !privacyHtml.includes("/remote/") ||
  !privacyHtml.includes("/demo/")
) {
  failures.push(
    "/privacy: analytics inclusion and /remote/ and /demo/ exclusion must be disclosed",
  );
}

if (failures.length > 0) {
  console.error("Built-site validation failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exitCode = 1;
} else {
  console.log(
    `Validated ${astroPages.length} public pages, internal links, metadata, and analytics boundaries.`,
  );
}
