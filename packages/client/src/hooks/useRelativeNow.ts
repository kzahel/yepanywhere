import { useEffect, useState, useSyncExternalStore } from "react";

export function useRelativeNow(intervalMs = 30 * 1000): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, intervalMs);
    return () => window.clearInterval(intervalId);
  }, [intervalMs]);

  return nowMs;
}

/**
 * One timer for every subscriber, running only while there are any. Shared
 * ticks also land in one React batch, where private intervals drift out of
 * phase and wake the page separately.
 */
function createSharedClock(periodMs: number) {
  const listeners = new Set<() => void>();
  let nowMs = Date.now();
  let timer: number | undefined;
  let stopped = true;

  const isStale = () => Math.abs(Date.now() - nowMs) >= periodMs;
  const tick = () => {
    nowMs = Date.now();
    for (const notify of listeners) notify();
  };
  // Browsers throttle timers in a hidden tab; catch up as the reader returns.
  const resync = () => {
    if (isStale()) tick();
  };

  return {
    getNow: () => {
      // A stopped clock has nobody to notify, so the first read after stopping
      // refreshes `nowMs` once and holds that snapshot stable across React's
      // render and dev-mode getSnapshot stability check.
      if (timer === undefined && stopped) {
        nowMs = Date.now();
        stopped = false;
      }
      return nowMs;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (timer === undefined) {
        nowMs = Date.now();
        stopped = false;
        timer = window.setInterval(tick, periodMs);
        document.addEventListener("visibilitychange", resync);
        window.addEventListener("focus", resync);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0 || timer === undefined) return;
        window.clearInterval(timer);
        timer = undefined;
        stopped = true;
        document.removeEventListener("visibilitychange", resync);
        window.removeEventListener("focus", resync);
      };
    },
  };
}

const minuteClock = createSharedClock(60 * 1000);
const secondClock = createSharedClock(1000);
const subscribeNothing = () => () => {};
const disabledNow = () => 0;

/**
 * The current time, refreshed each minute by one timer shared by every
 * subscriber, for components mounted many times over (one per list row).
 */
export function useMinuteNow(): number {
  return useSyncExternalStore(
    minuteClock.subscribe,
    minuteClock.getNow,
    minuteClock.getNow,
  );
}

/**
 * The current time, refreshed each second by one shared timer. Call it in the
 * component that renders the time, and pass `false` while no time is shown;
 * the value is then unspecified and holds no timer.
 */
export function useSecondNow(enabled = true): number {
  return useSyncExternalStore(
    enabled ? secondClock.subscribe : subscribeNothing,
    enabled ? secondClock.getNow : disabledNow,
    enabled ? secondClock.getNow : disabledNow,
  );
}

/**
 * Run `listener` on each tick of the shared second clock, for an owner that
 * must stop or freeze its reading at a moment of its own choosing.
 */
export const subscribeSecond = secondClock.subscribe;
