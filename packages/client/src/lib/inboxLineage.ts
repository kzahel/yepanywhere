import type { InboxItem, InboxResponse } from "../api/client";
import { INBOX_TIERS, type InboxTier } from "./inboxTiers";

/**
 * Creation lineage around the Inbox tiers (`inbox-hierarchy`). Parent rows live
 * here rather than among the shared session records: the sidebar lists every
 * loaded record, and an idle parent is loaded only for the Inbox.
 */
export interface InboxLineage {
  parents: Readonly<Record<string, InboxItem>>;
  hiddenChildCounts: Readonly<Record<string, number>>;
}

/** What rows show on older servers, or when no relationship is known. */
export const EMPTY_INBOX_LINEAGE: InboxLineage = {
  parents: {},
  hiddenChildCounts: {},
};

/** Most ancestors kept for rows an incomplete response did not report. */
const MAX_FALLBACK_PARENTS = 200;

/** The lineage fields of a response, or none when it reports none. */
export function inboxLineageFields(
  lineage: Partial<InboxLineage> | undefined,
): Partial<InboxLineage> {
  const { parents, hiddenChildCounts } = lineage ?? {};
  return {
    ...(parents && Object.keys(parents).length ? { parents } : {}),
    ...(hiddenChildCounts && Object.keys(hiddenChildCounts).length
      ? { hiddenChildCounts }
      : {}),
  };
}

/** How the stored sessions name each other while a snapshot is accepted. */
export interface InboxLineageContext {
  /** Accepted tier membership, including rows kept from earlier snapshots. */
  tiers: Record<InboxTier, readonly string[]>;
  /** The current id of a possibly remapped session. */
  resolveId: (sessionId: string) => string;
  /** Creator of a stored tier row, by its current id. */
  creatorOf: (sessionId: string) => string | undefined;
}

/** Which sessions a response settles, by current id. */
function inboxSnapshotCoverage(
  snapshot: Pick<InboxResponse, "parents" | InboxTier>,
  resolveId: (sessionId: string) => string,
) {
  // Sessions it lists, in a tier or as an ancestor.
  const reported = new Set<string>();
  // Creators of listed sessions; those not themselves listed are withheld.
  const named = new Set<string>();
  for (const [id, row] of [
    ...INBOX_TIERS.flatMap((tier) =>
      snapshot[tier].map((item) => [item.sessionId, item] as const),
    ),
    ...Object.entries(snapshot.parents ?? {}),
  ]) {
    reported.add(resolveId(id));
    if (row.createdBySessionId) named.add(resolveId(row.createdBySessionId));
  }
  return { reported, named };
}

/**
 * Sessions whose tier an incomplete response still decides. A listed ancestor
 * is in no tier now, and a creator it names without listing is archived or gone,
 * so neither may keep a tier from an earlier response.
 */
export function inboxSessionsSettledBy(
  snapshot: Pick<InboxResponse, "parents" | InboxTier>,
  resolveId: (sessionId: string) => string,
): ReadonlySet<string> {
  const { reported, named } = inboxSnapshotCoverage(snapshot, resolveId);
  return new Set([...reported, ...named]);
}

/**
 * The lineage to keep beside the accepted tiers, by current session id.
 *
 * The response decides everything about the rows and ancestors it reports,
 * including that a creator it names but does not list is gone. Earlier facts
 * survive only for tier rows an incomplete catalog left out, and for those rows'
 * own ancestors.
 */
export function acceptInboxLineage(
  previous: InboxLineage | undefined,
  snapshot: Pick<InboxResponse, "parents" | "hiddenChildCounts" | InboxTier>,
  { tiers, resolveId, creatorOf }: InboxLineageContext,
): InboxLineage {
  const byCurrentId = <T>(record: Readonly<Record<string, T>> | undefined) =>
    new Map(
      Object.entries(record ?? {}).map(([id, value]) => [resolveId(id), value]),
    );
  const incoming = byCurrentId(snapshot.parents);
  const { reported, named } = inboxSnapshotCoverage(snapshot, resolveId);

  const earlier = byCurrentId(previous?.parents);
  const shown = new Set(INBOX_TIERS.flatMap((tier) => tiers[tier]));
  const kept = new Map<string, InboxItem>();
  for (const row of shown) {
    if (reported.has(row)) continue;
    let creator = creatorOf(row);
    while (creator && kept.size < MAX_FALLBACK_PARENTS) {
      const id = resolveId(creator);
      const parent = earlier.get(id);
      // A shown or reported ancestor carries its own branch from there up.
      if (!parent || shown.has(id) || reported.has(id)) break;
      if (named.has(id) || kept.has(id)) break;
      kept.set(id, parent);
      creator = parent.createdBySessionId;
    }
  }

  const parents = new Map([...incoming, ...kept]);
  const counts = new Map(
    [...byCurrentId(previous?.hiddenChildCounts)].filter(
      ([id]) => !reported.has(id),
    ),
  );
  for (const [id, count] of byCurrentId(snapshot.hiddenChildCounts))
    counts.set(id, count);
  return {
    parents: Object.fromEntries(parents),
    hiddenChildCounts: Object.fromEntries(
      [...counts].filter(([id]) => shown.has(id) || parents.has(id)),
    ),
  };
}

/**
 * The stored lineage with remapped session ids resolved. A parent that a tier
 * now holds is dropped, so a session never appears in both.
 */
export function resolveInboxLineage(
  lineage: InboxLineage | undefined,
  tiers: Record<InboxTier, readonly string[]>,
  resolveId: (sessionId: string) => string,
): Partial<InboxLineage> {
  if (!lineage) return {};
  const inTier = new Set(INBOX_TIERS.flatMap((tier) => tiers[tier]));
  const parents: Record<string, InboxItem> = {};
  for (const [id, item] of Object.entries(lineage.parents)) {
    const sessionId = resolveId(id);
    if (inTier.has(sessionId)) continue;
    const creator = item.createdBySessionId;
    parents[sessionId] = {
      ...item,
      sessionId,
      ...(creator ? { createdBySessionId: resolveId(creator) } : {}),
    };
  }
  const hiddenChildCounts: Record<string, number> = {};
  for (const [id, count] of Object.entries(lineage.hiddenChildCounts))
    hiddenChildCounts[resolveId(id)] = count;
  return inboxLineageFields({ parents, hiddenChildCounts });
}
