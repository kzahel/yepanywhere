import { stat } from "node:fs/promises";
import {
  type LinkedSite,
  type LinkedSiteInspector,
  walkLinkedSite,
} from "@yep-anywhere/shared";
import {
  type AdmittedFile,
  openAdmittedFileSnapshot,
} from "../routes/mutable-file-cache.js";
import { readFileHandleBounded } from "./projectFileAccess.js";
import { createLruMap, refreshLruMap } from "../lib/lruCollections.js";

/** How long a walk is reused before the files it inspected are rechecked. */
const RECHECK_MS = 2000;
/** Largest document a walk reads for its links; a larger one is a leaf. */
export const MAX_LINKED_DOCUMENT_BYTES = 8 * 1024 * 1024;
/** Linked-site walks retained; an evicted root walks again on next use. */
const MAX_CACHED_SITES = 64;

interface CachedLinkedSite {
  site: LinkedSite;
  checkedAt: number;
  /** Every path the walk inspected, with what it found there. */
  stamps: Map<string, string>;
}

/**
 * A walk's inspector, which calls `keepUncached` when its answer may differ
 * next time though the file does not, as while project discovery is failing.
 */
type CachedSiteInspector = (
  ...args: [...Parameters<LinkedSiteInspector>, keepUncached: () => void]
) => ReturnType<LinkedSiteInspector>;

/** Least recently used first, bounded to `MAX_CACHED_SITES` walks. */
const linkedSites = createLruMap<string, CachedLinkedSite>();

/**
 * Everything `rootPath` links to (`walkLinkedSite`), reused for a moment and
 * then for as long as no file the walk inspected has changed, appeared or
 * disappeared. A walk an inspector asked to keep uncached is not reused at
 * all. `scope` separates walks whose inspectors differ, such as a
 * file vhost's and a public file share's.
 */
export async function cachedLinkedSite(
  scope: string,
  rootPath: string,
  inspect: CachedSiteInspector,
): Promise<LinkedSite> {
  const key = `${scope}\0${rootPath}`;
  const cached = linkedSites.get(key);
  const now = Date.now();
  if (
    cached &&
    (now - cached.checkedAt < RECHECK_MS ||
      (await stampsCurrent(cached.stamps)))
  ) {
    cached.checkedAt = now;
    refreshLruMap(linkedSites, key, cached);
    return cached.site;
  }
  const stamps = new Map<string, string>();
  let reusable = true;
  const site = await walkLinkedSite(rootPath, async (path, document) => {
    stamps.set(path, await fileStamp(path));
    return inspect(path, document, () => {
      reusable = false;
    });
  });
  if (!reusable) return site;
  refreshLruMap(linkedSites, key, { site, checkedAt: now, stamps });
  for (const oldest of linkedSites.keys()) {
    if (linkedSites.size <= MAX_CACHED_SITES) break;
    linkedSites.delete(oldest);
  }
  return site;
}

/**
 * A walk inspector's answer for a document a path policy admitted: its text
 * when it is at most `MAX_LINKED_DOCUMENT_BYTES`, else no content, so it is
 * served but not followed. Null when the path no longer names that file.
 */
async function readLinkedDocument(
  file: AdmittedFile,
): Promise<{ content?: string } | null> {
  if (file.stats.size > MAX_LINKED_DOCUMENT_BYTES) return {};
  try {
    const opened = await openAdmittedFileSnapshot(file);
    if (!opened) return null;
    try {
      const content = await readFileHandleBounded(
        opened.handle,
        MAX_LINKED_DOCUMENT_BYTES,
      );
      return content ? { content: content.toString("utf8") } : {};
    } finally {
      await opened.handle.close();
    }
  } catch (error) {
    // Still served; its links just are not followed.
    console.warn(
      `[LinkedSite] Cannot read ${file.resolvedPath} for links`,
      error,
    );
    return {};
  }
}

/**
 * An inspector's answer for a file outside any project descriptor, from what
 * the local file policy says of it.
 */
export async function inspectAdmittedFile(
  allowed:
    | { ok: true; file: AdmittedFile }
    | { ok: false; provisional?: boolean },
  document: boolean,
  keepUncached: () => void,
): Promise<{ content?: string } | null> {
  if (!allowed.ok) {
    if (allowed.provisional) keepUncached();
    return null;
  }
  if (!document) return {};
  const read = await readLinkedDocument(allowed.file);
  if (!read) keepUncached();
  return read;
}

async function fileStamp(path: string): Promise<string> {
  try {
    const stats = await stat(path);
    return `${stats.mtimeMs}:${stats.size}:${stats.isFile()}`;
  } catch {
    return "missing";
  }
}

async function stampsCurrent(stamps: Map<string, string>): Promise<boolean> {
  for (const [path, stamp] of stamps)
    if ((await fileStamp(path)) !== stamp) return false;
  return true;
}
