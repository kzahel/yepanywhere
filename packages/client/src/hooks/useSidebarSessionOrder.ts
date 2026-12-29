import { useMemo, useSyncExternalStore } from "react";
import { useClientSummarySourceKey } from "../lib/clientSummaryStore";
import type { SessionCollectionRecord } from "../lib/clientSummaryCollections";
import { getSessionInteractionStore } from "../lib/sessionInteractionOrder";

const NO_BOSSES: ReadonlyMap<string, string> = new Map();

/** One named sidebar section: a user-made category, an API client or a limited user. */
export interface SidebarSessionGroup<T> {
  name: string;
  rows: readonly T[];
}

function compareGroupNames(a: string, b: string): number {
  return (
    a.localeCompare(b, undefined, { sensitivity: "base" }) || a.localeCompare(b)
  );
}

/**
 * Sidebar chronology belongs to the user, independently of agent liveness.
 *
 * Sessions file under one section, first match wins: Bosses, then Starred,
 * then the listed boss they are under, then their sidebar category, then the
 * API client that created them, then (when `groupByCreator`) the limited user
 * who started them, then Last 24 Hours or Older. Only a starred session under a
 * boss is listed twice: in Starred, and with the rest of what the boss holds.
 * With `bossesInPlace` a boss files like any session, still holding the
 * sessions under it.
 */
export function useSidebarSessionOrder(
  records: readonly SessionCollectionRecord[],
  starred: readonly SessionCollectionRecord[],
  categorized: readonly SessionCollectionRecord[] = [],
  groupByCreator = false,
  /** Each boss, and each session under one, to that boss. */
  bossOf: ReadonlyMap<string, string> = NO_BOSSES,
  /** The rows of the sessions in `bossOf`, whichever list they came from. */
  bossRecords: readonly SessionCollectionRecord[] = [],
  /** File a boss where its own row would go, not in the Bosses section. */
  bossesInPlace = false,
) {
  const sourceKey = useClientSummarySourceKey();
  const store = getSessionInteractionStore(sourceKey);
  const raw = useSyncExternalStore(store.subscribe, store.read, store.read);
  return useMemo(() => {
    const interactions = new Map<string, number>(JSON.parse(raw));
    // This browser's own record of when the reader last wrote into each
    // session, and the server's record of when anyone did. The local one alone
    // would place a session by what *this* browser sent, so a session the
    // reader had answered on another device would file under older work,
    // where it was hard to find. Taking the later of the two moves a row as
    // soon as it is sent to, before the server reports the turn, while a fresh
    // browser with nothing stored still lands on the same chronology.
    const time = (record: SessionCollectionRecord) =>
      Math.max(
        interactions.get(record.id) ?? 0,
        Date.parse(record.lastHumanTurnAt ?? "") || 0,
        // Nothing has been written into it yet, or the provider does not report
        // it: fall back to when the session appeared.
        Date.parse(record.createdAt ?? "") ||
          // A row with no creation time either (an older server's
          // Antigravity rows) would otherwise sort as 1970, after every
          // loaded page: its last activity is the only chronology left.
          (record.lastHumanTurnAt ? 0 : Date.parse(record.updatedAt ?? "")) ||
          0,
      );
    const order = (rows: readonly SessionCollectionRecord[]) =>
      [...rows].sort((a, b) => time(b) - time(a) || a.id.localeCompare(b.id));
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    // The categorized feed reaches past the recent page; merge it in once.
    const merged = new Map<string, SessionCollectionRecord>();
    for (const record of [...records, ...categorized]) {
      merged.set(record.id, record);
    }
    // A feed-only session that files under no section here (a limited user's
    // own, ungrouped) belongs to the recent pages, not ahead of their paging.
    const paged = new Set(records.map(({ id }) => id));
    const categories = new Map<string, SessionCollectionRecord[]>();
    const apiClients = new Map<string, SessionCollectionRecord[]>();
    const creators = new Map<string, SessionCollectionRecord[]>();
    const ordinary: SessionCollectionRecord[] = [];
    const isBoss = ({ id }: SessionCollectionRecord) => bossOf.get(id) === id;
    const members = new Map<string, SessionCollectionRecord[]>();
    const bosses = new Map(
      bossRecords.filter(isBoss).map((record) => [record.id, record]),
    );
    // The roster says who is a boss and who is under one, not the lists that
    // happen to load, nor a star. It leaves out what the reader archived; a row
    // that says archived is only past the automatic age limit.
    for (const record of bossRecords) {
      const boss = bossOf.get(record.id);
      if (isBoss(record) || !boss || !bosses.has(boss)) continue;
      const held = members.get(boss);
      if (held) held.push(record);
      else members.set(boss, [record]);
    }
    // A boss shows however old it is, so it does not wait for its page.
    if (bossesInPlace)
      for (const [id, record] of bosses) {
        paged.add(id);
        if (!merged.has(id)) merged.set(id, record);
      }
    for (const record of merged.values()) {
      if (isBoss(record) && !bossesInPlace) continue;
      if (record.isStarred || (record.isArchived && !isBoss(record))) continue;
      if (!isBoss(record) && bosses.has(bossOf.get(record.id) ?? "")) continue;
      const group = record.sidebarCategory
        ? categories
        : record.apiClient
          ? apiClients
          : groupByCreator && record.createdByUser
            ? creators
            : null;
      const key =
        record.sidebarCategory || record.apiClient || record.createdByUser;
      if (group && key) {
        const filed = group.get(key);
        if (filed) filed.push(record);
        else group.set(key, [record]);
      } else if (paged.has(record.id)) {
        ordinary.push(record);
      }
    }
    const groups = (byName: Map<string, SessionCollectionRecord[]>) =>
      [...byName.keys()]
        .sort(compareGroupNames)
        .map((name) => ({ name, rows: order(byName.get(name) ?? []) }));
    return {
      bosses: bossesInPlace ? [] : order([...bosses.values()]),
      bossMembers: groups(members),
      starred: order([
        ...starred.filter((record) => !isBoss(record)),
        // A boss shows however far back its starred page is.
        ...(bossesInPlace
          ? [...bosses.values()].filter((record) => record.isStarred)
          : []),
      ]),
      categories: groups(categories),
      recent: order(ordinary.filter((record) => time(record) >= cutoff)),
      apiClients: groups(apiClients),
      creators: groups(creators),
      older: order(ordinary.filter((record) => time(record) < cutoff)),
    };
  }, [
    raw,
    records,
    starred,
    categorized,
    groupByCreator,
    bossOf,
    bossRecords,
    bossesInPlace,
  ]);
}
