/**
 * Demo-scoped browser storage.
 *
 * On yepanywhere.com the demo shares its origin, and so its storage, with the
 * hosted /remote/ client. The demo must not read a visitor's saved hosts,
 * change their real preferences or leave data behind, and its Reset must not
 * clear anything it does not own. Before any client module runs:
 *
 * - `localStorage` and `sessionStorage` become tab-scoped stores whose keys
 *   carry a demo prefix in the real `sessionStorage` (memory when that is
 *   unavailable), so a refresh keeps the visitor's demo preferences and
 *   closing the tab or pressing Reset forgets them;
 * - native `storage` events, which only another tab's writes produce, never
 *   reach the demo's listeners;
 * - composer history lives in memory, and IndexedDB opens fail as they do in
 *   a browser without storage, so the demo creates no database.
 *
 * `demoStorageIsolated` reports whether all of that took effect; the entry
 * shows a notice instead of the demo when it did not.
 */
import {
  type ComposerHistory,
  setComposerHistoryStore,
} from "../lib/composerHistory";

const PREFIX = "ya-demo:";

class ScopedStorage implements Storage {
  private readonly backing: Storage | null;
  private readonly prefix: string;
  private readonly memory = new Map<string, string>();

  constructor(backing: Storage | null, scope: string) {
    this.backing = backing;
    this.prefix = `${PREFIX}${scope}:`;
  }

  private keys(): string[] {
    if (!this.backing) return [...this.memory.keys()];
    const keys: string[] = [];
    for (let index = 0; index < this.backing.length; index += 1) {
      const key = this.backing.key(index);
      if (key?.startsWith(this.prefix))
        keys.push(key.slice(this.prefix.length));
    }
    return keys;
  }

  get length(): number {
    return this.keys().length;
  }

  key(index: number): string | null {
    return this.keys()[index] ?? null;
  }

  getItem(key: string): string | null {
    if (!this.backing) return this.memory.get(key) ?? null;
    return this.backing.getItem(this.prefix + key);
  }

  setItem(key: string, value: string): void {
    if (!this.backing) {
      this.memory.set(key, String(value));
      return;
    }
    this.backing.setItem(this.prefix + key, String(value));
  }

  removeItem(key: string): void {
    if (!this.backing) {
      this.memory.delete(key);
      return;
    }
    this.backing.removeItem(this.prefix + key);
  }

  clear(): void {
    for (const key of this.keys()) this.removeItem(key);
  }
}

function realSessionStorage(): Storage | null {
  try {
    const storage = window.sessionStorage;
    const probe = `${PREFIX}probe`;
    storage.setItem(probe, "1");
    storage.removeItem(probe);
    return storage;
  } catch {
    return null;
  }
}

const backing = realSessionStorage();

/** Forget every value the demo stored in this tab. */
export function clearDemoStorage(): void {
  if (!backing) return;
  const owned: string[] = [];
  for (let index = 0; index < backing.length; index += 1) {
    const key = backing.key(index);
    if (key?.startsWith(PREFIX)) owned.push(key);
  }
  for (const key of owned) backing.removeItem(key);
}

/** An open request that fails, as IndexedDB does without browser storage. */
function refusedOpen(): IDBOpenDBRequest {
  const request = new EventTarget() as EventTarget & {
    [key: string]: unknown;
  };
  Object.assign(request, {
    error: new DOMException(
      "The interactive demo keeps no browser databases",
      "NotAllowedError",
    ),
    onblocked: null,
    onerror: null,
    onsuccess: null,
    onupgradeneeded: null,
    readyState: "pending",
    result: undefined,
    source: null,
    transaction: null,
  });
  queueMicrotask(() => {
    request.readyState = "done";
    const event = new Event("error");
    const handler = request.onerror;
    if (typeof handler === "function") handler.call(request, event);
    request.dispatchEvent(event);
  });
  return request as unknown as IDBOpenDBRequest;
}

const refusingIndexedDb = {
  cmp: (first: unknown, second: unknown) =>
    first === second ? 0 : String(first) < String(second) ? -1 : 1,
  databases: () => Promise.resolve([]),
  deleteDatabase: refusedOpen,
  open: refusedOpen,
} as unknown as IDBFactory;

const history = new Map<string, ComposerHistory>();

function install(): boolean {
  const local = new ScopedStorage(backing, "l");
  const session = new ScopedStorage(backing, "s");
  try {
    // Another tab's writes (for example /remote/ preferences) are not the
    // demo's; stop them before any client listener sees them.
    window.addEventListener(
      "storage",
      (event) => event.stopImmediatePropagation(),
      { capture: true },
    );
    for (const [name, value] of [
      ["localStorage", local],
      ["sessionStorage", session],
      ["indexedDB", refusingIndexedDb],
    ] as const)
      Object.defineProperty(window, name, { configurable: true, value });
    setComposerHistoryStore({
      read: async (scope) => {
        const stored = history.get(scope);
        return stored ? structuredClone(stored) : null;
      },
      write: async (scope, value) => {
        history.set(scope, structuredClone(value));
      },
    });
  } catch {
    return false;
  }
  if (
    window.localStorage !== local ||
    window.sessionStorage !== session ||
    window.indexedDB !== refusingIndexedDb
  )
    return false;
  // The demo opens in the dark theme, like the product screenshots.
  if (local.getItem("yep-anywhere-theme") === null)
    local.setItem("yep-anywhere-theme", "dark");
  return true;
}

export const demoStorageIsolated = install();
