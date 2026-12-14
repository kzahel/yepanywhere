import { ScheduleApi } from "../core-api/schedule-handlers.js";
import type { CoreApi, CoreApiSources } from "../core-api/service.js";
import { apiSessionState } from "../core-api/owned-sessions.js";
import { getLogger } from "../logging/logger.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { SqliteDatabase } from "../storage/sqlite.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { createScheduleDispatcher } from "./dispatcher.js";
import { ScheduleRunner } from "./runner.js";
import { ScheduleStore } from "./store.js";

/** Effective scheduling authority: both settings, management default-off. */
function schedulingEnabled(
  settings?: Pick<ServerSettingsService, "getSetting">,
) {
  return (
    settings?.getSetting("agentApiManagementEnabled") === true &&
    (settings.getSetting("agentApiSchedulingEnabled") ?? true) === true
  );
}

/**
 * Own the profile's schedules for the app lifetime: attach the v0 handlers to
 * `sources`, start the runner, and stop both when `lifetime` aborts, before
 * the profile closes its shared SQLite connection.
 */
export function startScheduleRuntime(deps: {
  database: SqliteDatabase;
  core: Pick<CoreApi, "call">;
  sources: CoreApiSources;
  supervisor: Pick<Supervisor, "getProcessForSession">;
  settings?: Pick<ServerSettingsService, "getSetting">;
  lifetime: AbortSignal;
}) {
  if (deps.lifetime.aborted) return;
  const enabled = () => schedulingEnabled(deps.settings);
  const commands = deps.sources.commands;
  const store = new ScheduleStore(deps.database);
  const dispatcher = createScheduleDispatcher({
    core: deps.core,
    receipts: commands?.store,
    followReceipt: commands
      ? (receiptId, after, signal) =>
          commands.follow(receiptId, { after, waitMs: "4000" }, signal)
      : undefined,
    sessionBusy(sessionId) {
      const process = deps.supervisor.getProcessForSession(sessionId);
      return Boolean(
        process && !process.isTerminated && apiSessionState(process) !== "idle",
      );
    },
    enabled,
  });
  const runner = new ScheduleRunner({
    store,
    dispatcher: dispatcher.dispatch,
    isRunActive: dispatcher.isRunActive,
  });
  deps.sources.schedules = new ScheduleApi(
    store,
    runner,
    () => !deps.lifetime.aborted && enabled(),
    (receiptId) => commands?.store.get(receiptId)?.sessionId,
  );
  let closed: Promise<void> | undefined;
  deps.lifetime.addEventListener(
    "abort",
    () => {
      runner.stop();
      dispatcher.close();
      closed = runner.idle().then(() => store.close());
    },
    { once: true },
  );
  runner.start().catch((error: unknown) => {
    getLogger().error({ err: error }, "Schedule runner failed to start");
  });
  return { waitForClose: () => closed };
}
