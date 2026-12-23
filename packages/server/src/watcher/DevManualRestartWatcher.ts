import { dirname, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DevManualRestartNotice } from "@yep-anywhere/shared/safe-restart";
import {
  getDevManualRestartDescriptorPath,
  readDevManualRestartStatus,
} from "../dev-reload-dependencies.js";
import {
  getActiveRollingHostSource,
  onActiveHostChange,
} from "../sdk/providers/provider-host-pool.js";
import { watchDevInputs } from "./DevDependencyWatcher.js";
import type { EventBus } from "./EventBus.js";

const RECHECK_MS = 10_000;

const notices = new WeakMap<EventBus, DevManualRestartNotice>();

export function getDevManualRestartNotice(eventBus: EventBus) {
  return notices.get(eventBus);
}

export function watchDevManualRestart(
  root: string,
  eventBus: EventBus,
  debounceMs: number,
  recheckMs = RECHECK_MS,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: NodeJS.Timeout | undefined;
  let refreshing = false;
  let sourceChanged = false;
  let status: Awaited<ReturnType<typeof readDevManualRestartStatus>>;
  let files = ["scripts/*"];

  const onChange = () => {
    sourceChanged = true;
    if (!refreshing) schedule(debounceMs, true);
  };
  const unsubscribeHost = onActiveHostChange(onChange);
  let stopSource = watchDevInputs(root, files, onChange);
  const descriptorPath = getDevManualRestartDescriptorPath();
  const descriptorParent = descriptorPath && dirname(dirname(descriptorPath));
  const stopDescriptor =
    descriptorPath &&
    descriptorParent &&
    watchDevInputs(
      descriptorParent,
      [relative(descriptorParent, descriptorPath).split(sep).join("/")],
      onChange,
    );

  function schedule(delay: number, scanSources: boolean) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void refresh(scanSources);
    }, delay);
  }

  async function refresh(scanSources: boolean) {
    refreshing = true;
    sourceChanged = false;
    let retry = false;
    try {
      if (!scanSources && (await status?.verifyHost?.(signal))) return;
      const next = await readDevManualRestartStatus(
        signal,
        getActiveRollingHostSource(),
      );
      if (signal.aborted || sourceChanged) return;
      if (!next) {
        retry = true;
        return;
      }
      if (!isDeepStrictEqual(files, next.files)) {
        stopSource();
        files = next.files;
        stopSource = watchDevInputs(root, files, onChange);
        // Close the gap between reading a new graph and watching its inputs.
        sourceChanged = true;
      }

      const previous = status?.notice;
      status = next;
      if (!isDeepStrictEqual(previous, next.notice)) {
        if (next.notice) notices.set(eventBus, next.notice);
        else notices.delete(eventBus);
        eventBus.emit({
          type: "dev-manual-restart-changed",
          manualRestartNotice: next.notice ?? null,
          timestamp: new Date().toISOString(),
        });
      }
    } catch {
      // Keep the last good status and watch leases through checkout races.
      retry = true;
    } finally {
      refreshing = false;
      if (!signal.aborted) {
        if (sourceChanged) schedule(debounceMs, true);
        else if (retry || status?.verifyHost) schedule(recheckMs, retry);
      }
    }
  }

  void refresh(true);
  return () => {
    unsubscribeHost();
    controller.abort();
    clearTimeout(timer);
    stopSource();
    if (stopDescriptor) stopDescriptor();
    notices.delete(eventBus);
  };
}
