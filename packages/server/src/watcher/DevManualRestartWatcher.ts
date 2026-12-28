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
  let timerAt = 0;
  let timerScansSources = false;
  let refreshing = true;
  let sourceChanged = false;
  let gapObserved = false;
  let status: Awaited<ReturnType<typeof readDevManualRestartStatus>>;
  let files = ["scripts/*"];
  // On macOS `fs.watch` returns before its native stream starts, and other
  // watches opening or closing restart that stream. Writes made meanwhile are
  // never reported and nothing announces the start, so keep rescanning at
  // growing intervals until the watches are `recheckMs` old.
  let watchedAt = performance.now();

  const onChange = () => {
    if (signal.aborted) return;
    sourceChanged = true;
    if (!refreshing) schedule(debounceMs, true);
  };
  const onGap = () => {
    if (signal.aborted) return;
    watchedAt = performance.now();
    // Unlike a change, a gap neither discards a running read nor postpones a
    // scan that is already due, so watch churn cannot starve the notice.
    if (refreshing) gapObserved = true;
    else if (!timer || !timerScansSources || timerAt > watchedAt + debounceMs)
      schedule(debounceMs, true);
  };
  const watchInputs = (parent: string, inputs: string[]) => {
    const { ready, stop } = watchDevInputs(parent, inputs, onChange, onGap);
    // Writes made while attaching went unreported.
    void ready.then(onGap);
    return stop;
  };
  const unsubscribeHost = onActiveHostChange(onChange);
  let stopSource = watchInputs(root, files);
  const descriptorPath = getDevManualRestartDescriptorPath();
  const descriptorParent = descriptorPath && dirname(dirname(descriptorPath));
  const stopDescriptor =
    descriptorPath &&
    descriptorParent &&
    watchInputs(descriptorParent, [
      relative(descriptorParent, descriptorPath).split(sep).join("/"),
    ]);

  function schedule(delay: number, scanSources: boolean) {
    if (signal.aborted) return;
    clearTimeout(timer);
    timerAt = performance.now() + delay;
    timerScansSources = scanSources;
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
      gapObserved = false;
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
        stopSource = watchInputs(root, files);
        watchedAt = performance.now();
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
        const watchAge = performance.now() - watchedAt;
        const settling = watchAge < recheckMs;
        if (sourceChanged || gapObserved) schedule(debounceMs, true);
        else if (settling) schedule(Math.max(debounceMs, watchAge), true);
        else if (retry || status?.verifyHost) schedule(recheckMs, retry);
      }
    }
  }

  void refresh(true);
  return () => {
    unsubscribeHost();
    controller.abort();
    clearTimeout(timer);
    timer = undefined;
    stopSource();
    if (stopDescriptor) stopDescriptor();
    notices.delete(eventBus);
  };
}
