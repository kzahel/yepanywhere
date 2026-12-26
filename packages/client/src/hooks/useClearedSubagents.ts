import { useCallback, useEffect, useState } from "react";
import { getLocalStorage } from "../lib/localStorageValue";
import {
  groupSessionSubagents,
  type SessionSubagent,
  type SessionSubagentGroups,
} from "../lib/sessionSubagentGroups";

function read(key: string): Set<string> {
  try {
    const saved: unknown = JSON.parse(getLocalStorage()?.getItem(key) ?? "[]");
    if (Array.isArray(saved) && saved.every((id) => typeof id === "string"))
      return new Set(saved);
  } catch {
    // Missing or invalid browser state should never hide a worker.
  }
  return new Set();
}

const identity = (row: SessionSubagent) => `${row.kind}:${row.id}`;

/** The parent keys this component by source, session and rail. Dismiss only
 * observed rows, never a whole status or a transiently incomplete roster. */
export function useClearedSubagents(
  key: string,
  groups: SessionSubagentGroups,
  boss: boolean,
) {
  const [hidden, setHidden] = useState(() => read(key));
  const save = useCallback(
    (next: Set<string>) => {
      setHidden(next);
      try {
        if (next.size)
          getLocalStorage()?.setItem(key, JSON.stringify([...next]));
        else getLocalStorage()?.removeItem(key);
      } catch {
        // Clear still works for this mount when browser storage is full.
      }
    },
    [key],
  );
  const settled = boss ? groups.done : groups.inactive;
  const visible = settled.filter((row) => !hidden.has(identity(row)));
  // An observed revival starts a new lifecycle, even if it settles again
  // under the same ID. Ignore rows missing during a partial refresh.
  useEffect(() => {
    if (!hidden.size) return;
    const next = new Set(hidden);
    for (const row of groups.active) next.delete(identity(row));
    if (boss) for (const row of groups.inactive) next.delete(identity(row));
    if (next.size !== hidden.size) save(next);
  }, [boss, groups, hidden, save]);

  return {
    groups:
      visible.length === settled.length
        ? groups
        : groupSessionSubagents([
            ...groups.active,
            ...(boss ? groups.inactive : groups.done),
            ...visible,
          ]),
    clear: visible.length
      ? () => save(new Set([...hidden, ...visible.map(identity)]))
      : undefined,
  };
}
