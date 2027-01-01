/**
 * Remembers, briefly, that a live transcript shows a file. A media player or a
 * chunked download reads one file in many ranges, and each read would
 * otherwise load and render the transcript again. Only that answer is reused:
 * the grant, and the file policy for a file outside the project, are still
 * checked on every read. Nothing is remembered about a file not shown.
 */
const SHOWN_FILE_TTL_MS = 30_000;
const MAX_SHOWN_FILES = 256;

export function createShownFileMemory(now: () => number = Date.now) {
  /** By share service, so that one server's sessions never answer another's. */
  const byService = new WeakMap<object, Map<string, number>>();
  return {
    has(service: object, key: readonly string[]): boolean {
      const expiresAt = byService.get(service)?.get(JSON.stringify(key));
      return expiresAt !== undefined && now() < expiresAt;
    },
    add(service: object, key: readonly string[]): void {
      const files = byService.get(service) ?? new Map<string, number>();
      byService.set(service, files);
      const id = JSON.stringify(key);
      files.delete(id);
      files.set(id, now() + SHOWN_FILE_TTL_MS);
      const oldest = files.keys().next().value;
      if (files.size > MAX_SHOWN_FILES && oldest !== undefined)
        files.delete(oldest);
    },
  };
}
