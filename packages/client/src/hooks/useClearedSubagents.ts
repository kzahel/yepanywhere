import { useCallback, useEffect, useState } from "react";
import { getLocalStorage } from "../lib/localStorageValue";
import { getServerClockTimestamp } from "../lib/serverClock";
import {
  groupSessionSubagents,
  type SessionSubagent,
  type SessionSubagentGroups,
} from "../lib/sessionSubagentGroups";

type Clears = Map<string, number>;

/** One key per rail, whichever surfaces show it. */
export const clearedSubagentsKey = (
  source: string,
  sessionId: string,
  boss: boolean,
) => `yepanywhere:cleared-rail:${JSON.stringify([source, sessionId, boss])}`;

const followers = new Map<string, Set<(next: Clears) => void>>();

/** Hear every change to these clears, from this tab and from others. */
function follow(key: string, onChange: (next: Clears) => void) {
  const same = followers.get(key) ?? new Set();
  followers.set(key, same.add(onChange));
  const onStorage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) onChange(read(key));
  };
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener("storage", onStorage);
    same.delete(onChange);
    if (!same.size && followers.get(key) === same) followers.delete(key);
  };
}

function read(key: string): Clears {
  try {
    const saved: unknown = JSON.parse(getLocalStorage()?.getItem(key) ?? "{}");
    const result: Clears = new Map();
    if (saved && typeof saved === "object")
      for (const [id, time] of Object.entries(saved))
        if (typeof time === "number" && Number.isFinite(time))
          result.set(id, time);
    return result;
  } catch {
    // Missing or invalid browser state should never hide a worker.
    return new Map();
  }
}

const resultKey = (
  row: SessionSubagent,
  status = row.status,
  unread = !!row.unread,
) => JSON.stringify([row.kind, row.id, status, unread]);
const updated = (row: SessionSubagent) => Date.parse(row.updatedAt ?? "") || 0;

/** The parent keys this component by source, session and rail. Dismiss only
 * observed rows, never a whole status or a transiently incomplete roster. */
export function useClearedSubagents(
  key: string,
  groups: SessionSubagentGroups,
  boss: boolean,
) {
  const [hidden, setHidden] = useState(() => read(key));
  const [shownKey, setShownKey] = useState(key);
  if (shownKey !== key) {
    setShownKey(key);
    setHidden(read(key));
  }
  useEffect(() => follow(key, setHidden), [key]);
  const save = useCallback(
    (next: Clears) => {
      setHidden(next);
      for (const show of followers.get(key) ?? []) show(next);
      try {
        if (next.size)
          getLocalStorage()?.setItem(
            key,
            JSON.stringify(Object.fromEntries(next)),
          );
        else getLocalStorage()?.removeItem(key);
      } catch {
        // Clear still works for this mount when browser storage is full.
      }
    },
    [key],
  );
  const settled = boss ? groups.done : groups.inactive;
  const visible = settled.filter((row) => {
    const cutoff = hidden.get(resultKey(row));
    return cutoff === undefined || updated(row) > cutoff;
  });
  // Created sessions can revive before their timestamps catch up. Native
  // children with dates can transiently look running during hydration, so
  // let their timestamp or changed outcome establish a new result.
  useEffect(() => {
    if (!hidden.size) return;
    const revived = boss
      ? [...groups.active, ...groups.inactive]
      : groups.active;
    const remove = revived.flatMap((row) => {
      if (row.kind === "provider_child" && updated(row)) return [];
      const status = boss ? "done" : "finished";
      return [
        resultKey(row, status, false),
        resultKey(row, status, true),
      ].filter((id) => hidden.has(id));
    });
    if (!remove.length) return;
    const next = read(key);
    for (const id of remove)
      if (next.get(id) === hidden.get(id)) next.delete(id);
    save(next);
  }, [boss, groups, hidden, key, save]);

  function clear() {
    // Merge only this click into the latest data, including other tabs.
    const next = read(key);
    const now = getServerClockTimestamp();
    for (const row of visible) {
      const id = resultKey(row);
      // Older session metadata can arrive after the click. It is still part
      // of the result being dismissed, even when it advances the row's age.
      const time =
        row.kind === "provider_child"
          ? updated(row) || now
          : Math.max(now, updated(row));
      next.set(id, Math.max(time, next.get(id) ?? 0));
      if (row.unread)
        next.set(resultKey(row, row.status, false), next.get(id) ?? time);
    }
    save(next);
  }

  return {
    groups:
      visible.length === settled.length
        ? groups
        : groupSessionSubagents([
            ...groups.active,
            ...(boss ? groups.inactive : groups.done),
            ...visible,
          ]),
    clear: visible.length ? clear : undefined,
  };
}
