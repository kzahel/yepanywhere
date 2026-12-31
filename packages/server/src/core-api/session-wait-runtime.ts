import { getLogger } from "../logging/logger.js";
import { SessionWaitStore } from "../session-waits/index.js";
import type { SqliteDatabase } from "../storage/sqlite.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { EventBus } from "../watcher/EventBus.js";
import { SessionWaitApi } from "./session-wait-handlers.js";
import type { CoreApiSources } from "./sources.js";

/**
 * Attach session waits to these sources until the profile closes. A changed
 * wait is announced by its own event, which wakes followers of that session and
 * of the inbox and invalidates no session catalog. A wait keeps an idle provider
 * process only when it was registered with keepAlive.
 */
export function startSessionWaits(deps: {
  database: SqliteDatabase;
  sources: CoreApiSources;
  eventBus?: Pick<EventBus, "emit">;
  lifetime: AbortSignal;
  supervisor?: Pick<Supervisor, "setIdleHold">;
}): void {
  if (deps.lifetime.aborted) return;
  const store = new SessionWaitStore(deps.database, {
    onChange(sessionId) {
      try {
        deps.eventBus?.emit({
          type: "session-waits-changed",
          sessionId,
          timestamp: new Date().toISOString(),
        });
      } catch (error) {
        getLogger().warn(
          { error, sessionId },
          "Session wait notification failed",
        );
      }
    },
  });
  deps.sources.sessionWaits = new SessionWaitApi(store);
  deps.supervisor?.setIdleHold((sessionId) => {
    try {
      return store.keepsAlive(sessionId);
    } catch (error) {
      // Asked again within the reaper's recheck interval.
      getLogger().warn({ error, sessionId }, "Session wait hold check failed");
      return true;
    }
  });
  deps.lifetime.addEventListener(
    "abort",
    () => {
      deps.sources.sessionWaits = undefined;
      deps.supervisor?.setIdleHold(undefined);
      store.close();
    },
    { once: true },
  );
}
