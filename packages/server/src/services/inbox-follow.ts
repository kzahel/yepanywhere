import type { EventBus } from "../watcher/index.js";
import {
  busEventChangesSessionCollection,
  type SessionCollectionGeneration,
} from "../sessions/sessionCollectionGeneration.js";

export async function waitForInboxChange(
  generation: SessionCollectionGeneration,
  bus: EventBus | undefined,
  cursor: number | undefined,
  waitMs: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const start = generation.clientToken;
  if (cursor !== undefined && cursor < start)
    return { revision: start, changed: true };

  // The token also reads the creation store. Keep that I/O out of bus fan-out.
  await new Promise<void>((resolve) => {
    function finish() {
      clearTimeout(timer);
      unsubscribe?.();
      signal?.removeEventListener("abort", finish);
      resolve();
    }
    const timer = setTimeout(finish, waitMs);
    const unsubscribe = bus?.subscribe((event) => {
      if (
        busEventChangesSessionCollection(event) ||
        event.type === "session-provider-phase-changed"
      )
        finish();
    });
    signal?.addEventListener("abort", finish, { once: true });
  });
  signal?.throwIfAborted();
  const revision = generation.clientToken;
  return { revision, changed: revision !== start };
}
