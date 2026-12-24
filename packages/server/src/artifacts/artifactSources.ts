import { open, realpath } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { createLocalResourcePathPolicy } from "../routes/local-resource-policy.js";
import { parseArtifactRebuildDescriptor } from "../services/ArtifactRebuildService.js";

export type ArtifactFilePolicy = Pick<
  ReturnType<typeof createLocalResourcePathPolicy>,
  "findAllowedFilePaths"
>;

/** Producer comments sit in the page's markup, not past megabytes of data. */
const MAX_SCANNED_BYTES = 8 * 1024 * 1024;
const MAX_SOURCES = 8;
/** Distinct names tried before giving up, however many a page declares. */
const MAX_CANDIDATES = 64;

/** Formats a page is written in, likeliest first. */
const SOURCE_EXTENSIONS = [
  ".md",
  ".qmd",
  ".mdx",
  ".markdown",
  ".rmd",
  ".rst",
  ".adoc",
  ".org",
  ".typ",
  ".tex",
  ".ipynb",
  ".py",
  ".r",
];

/** Directories that hold build output beside, not among, the sources. */
const BUILD_DIRECTORIES = new Set([
  "_build",
  "_site",
  "build",
  "dist",
  "html",
  "out",
  "output",
  "public",
]);

async function readHead(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, MAX_SCANNED_BYTES));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

/** Files named by the page's `ya-source-target:v1` comments. */
function targetSources(html: string, directory: string): string[] {
  const map = /<!--\s*# sourceMappingURL=(\S+)\s*-->/.exec(html)?.[1];
  const base = map ? dirname(resolve(directory, map)) : directory;
  const sources = new Set<string>();
  for (const match of html.matchAll(
    /<!--\s*ya-source-target:v1\s+(\{[\s\S]*?\})\s*-->/g,
  )) {
    let target: unknown;
    try {
      target = JSON.parse(match[1]!);
    } catch {
      continue;
    }
    const source = (target as { source?: unknown } | null)?.source;
    if (typeof source !== "string" || !source) continue;
    if (/^[a-z][a-z\d+.-]*:|^\/\/|\\/i.test(source)) continue;
    sources.add(resolve(base, source));
    if (sources.size >= MAX_CANDIDATES) break;
  }
  return [...sources];
}

/** Source-format files named by the page's declared rebuild command. */
function rebuildSources(html: string): string[] {
  const command = parseArtifactRebuildDescriptor(html)?.proposedRegistration;
  if (!command) return [];
  return command.argv
    .filter((item) => SOURCE_EXTENSIONS.includes(extname(item).toLowerCase()))
    .map((item) => resolve(command.cwd, item));
}

/** `talk.md` beside `talk.html`, or above it when that is a build folder. */
function siblingSources(page: string): string[] {
  const directory = dirname(page);
  const stem = basename(page, extname(page));
  const directories = BUILD_DIRECTORIES.has(basename(directory).toLowerCase())
    ? [directory, dirname(directory)]
    : [directory];
  return directories.flatMap((candidate) =>
    SOURCE_EXTENSIONS.map((extension) => join(candidate, stem + extension)),
  );
}

/**
 * The files `page` was built from, best evidence first: what the page itself
 * declares, then a same-named file in a source format. Only existing files the
 * host's file-access policy allows are named, so a page cannot use its own
 * comments to learn or expose a path the viewer could not already open.
 */
export async function findArtifactSources(
  page: string,
  policy: ArtifactFilePolicy,
): Promise<string[]> {
  const html = await readHead(page);
  const candidates = [
    ...new Set([
      ...targetSources(html, dirname(page)),
      ...rebuildSources(html),
      ...siblingSources(page),
    ]),
  ]
    // A dotfile is configuration or a secret, never what a page is written in.
    .filter((path) => !basename(path).startsWith("."))
    .slice(0, MAX_CANDIDATES);
  const allowed = await policy.findAllowedFilePaths(candidates);
  const found = new Set<string>();
  for (const candidate of candidates) {
    if (!allowed.has(candidate)) continue;
    const path = await realpath(candidate).catch(() => null);
    if (path && path !== page) found.add(path);
    if (found.size >= MAX_SOURCES) break;
  }
  return [...found];
}
