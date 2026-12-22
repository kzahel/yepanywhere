import { sharedDatabase } from "./diagnostics/idb";

const DB_NAME = "yep-anywhere-media-thumbnails";
const METADATA = "metadata";
const BLOBS = "blobs";
const BUDGET = "budget";
const TOTAL_BYTES = "totalBytes";
const BY_ACCESS = "byLastAccessedAt";
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface ThumbnailMetadata {
  bytes: number;
  storedAt: number;
  lastAccessedAt: number;
  /** Revalidates a thumbnail whose original can change. */
  etag?: string;
}

export interface CachedThumbnail {
  blob: Blob;
  etag?: string;
}

/** v2 skips entries from clients that also stored fallback originals. */
export function mediaThumbCacheKey(
  sourceKey: string,
  itemId: string,
  width: number,
): string {
  return JSON.stringify([sourceKey, itemId, width, "v2"]);
}

function keyMatchesSource(key: IDBValidKey, sourceKey: string): boolean {
  if (typeof key !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) && parsed[0] === sourceKey;
  } catch {
    return false;
  }
}

export function createMediaThumbCache(maxBytes = MAX_CACHE_BYTES) {
  const database = sharedDatabase(DB_NAME, 1, (db) => {
    db.createObjectStore(METADATA).createIndex(BY_ACCESS, "lastAccessedAt");
    db.createObjectStore(BLOBS);
    db.createObjectStore(BUDGET);
  });

  const cache = {
    async load(key: string): Promise<Blob | null> {
      return (await cache.loadEntry(key))?.blob ?? null;
    },

    async loadEntry(key: string): Promise<CachedThumbnail | null> {
      return database
        .run(
          (db) =>
            new Promise<CachedThumbnail | null>((resolve, reject) => {
              const tx = db.transaction([METADATA, BLOBS], "readwrite");
              const metadata = tx.objectStore(METADATA);
              let found: CachedThumbnail | null = null;
              tx.oncomplete = () => resolve(found);
              tx.onabort = () => reject(tx.error);
              const record = metadata.get(key);
              record.onsuccess = () => {
                const entry = record.result as ThumbnailMetadata | undefined;
                const now = Date.now();
                if (!entry || now - entry.storedAt >= MAX_AGE_MS) return;
                const read = tx.objectStore(BLOBS).get(key);
                read.onsuccess = () => {
                  if (!read.result) return;
                  found = { blob: read.result, etag: entry.etag };
                  // Chromium copies Blob files on put. A cache hit only touches metadata.
                  metadata.put({ ...entry, lastAccessedAt: now }, key);
                };
              };
            }),
        )
        .catch(() => null);
    },

    async store(key: string, blob: Blob, etag?: string): Promise<void> {
      if (blob.size === 0 || blob.size > maxBytes) return;
      await database
        .run(
          (db) =>
            new Promise<void>((resolve, reject) => {
              // The byte ledger and both entries commit together, even across tabs.
              const tx = db.transaction([METADATA, BLOBS, BUDGET], "readwrite");
              const metadata = tx.objectStore(METADATA);
              const blobs = tx.objectStore(BLOBS);
              const budget = tx.objectStore(BUDGET);
              tx.oncomplete = () => resolve();
              tx.onabort = () => reject(tx.error);
              const previous = metadata.get(key);
              const total = budget.get(TOTAL_BYTES);
              total.onsuccess = () => {
                let bytes =
                  (total.result ?? 0) -
                  (previous.result?.bytes ?? 0) +
                  blob.size;
                const write = () => {
                  const now = Date.now();
                  metadata.put(
                    {
                      bytes: blob.size,
                      storedAt: now,
                      lastAccessedAt: now,
                      ...(etag ? { etag } : {}),
                    },
                    key,
                  );
                  blobs.put(blob, key);
                  budget.put(bytes, TOTAL_BYTES);
                };
                if (bytes <= maxBytes) {
                  write();
                  return;
                }
                const oldest = metadata.index(BY_ACCESS).openCursor();
                oldest.onsuccess = () => {
                  const cursor = oldest.result;
                  if (!cursor || bytes <= maxBytes) {
                    write();
                    return;
                  }
                  if (cursor.primaryKey !== key) {
                    bytes -= (cursor.value as ThumbnailMetadata).bytes;
                    blobs.delete(cursor.primaryKey);
                    cursor.delete();
                  }
                  cursor.continue();
                };
              };
            }),
        )
        .catch(() => {});
    },

    async clear(sourceKey?: string): Promise<void> {
      await database
        .run(
          (db) =>
            new Promise<void>((resolve, reject) => {
              const tx = db.transaction([METADATA, BLOBS, BUDGET], "readwrite");
              const metadata = tx.objectStore(METADATA);
              const blobs = tx.objectStore(BLOBS);
              const budget = tx.objectStore(BUDGET);
              tx.oncomplete = () => resolve();
              tx.onabort = () => reject(tx.error);
              if (sourceKey === undefined) {
                metadata.clear();
                blobs.clear();
                budget.put(0, TOTAL_BYTES);
                return;
              }
              let remainingBytes = 0;
              const cursorRequest = metadata.openCursor();
              cursorRequest.onsuccess = () => {
                const cursor = cursorRequest.result;
                if (!cursor) {
                  budget.put(remainingBytes, TOTAL_BYTES);
                  return;
                }
                const entry = cursor.value as ThumbnailMetadata;
                if (keyMatchesSource(cursor.primaryKey, sourceKey)) {
                  blobs.delete(cursor.primaryKey);
                  cursor.delete();
                } else {
                  remainingBytes += entry.bytes;
                }
                cursor.continue();
              };
            }),
        )
        .catch(() => {});
    },
  };
  return cache;
}

export const mediaThumbCache = createMediaThumbCache();
