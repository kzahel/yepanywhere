import type { CreatedSessionParentSource } from "../sessions/created-session-parent-read.js";

/** Ancestor hops above a tier row; deeper creators stay unlisted. */
const MAX_ANCESTOR_DEPTH = 8;

/**
 * Batched reads behind one response's lineage. A session is eligible when it is
 * not archived and lies within the response's project scope.
 */
export interface InboxLineageReads {
  /** Confirmed creator by session id. */
  creatorsOf(ids: readonly string[]): ReadonlyMap<string, string>;
  eligible(ids: readonly string[]): ReadonlySet<string>;
  /** Number of eligible sessions each id created. */
  childTotals(creatorIds: readonly string[]): ReadonlyMap<string, number>;
}

export interface InboxLineage {
  /** Creator by session id, for tier rows and listed ancestors. */
  creators: ReadonlyMap<string, string>;
  /** Eligible ancestors of tier rows that are in no tier. */
  ancestorIds: readonly string[];
  /** Eligible created children in no tier, by creator; never zero. */
  hiddenChildCounts: Readonly<Record<string, number>>;
}

/**
 * Same-host creation lineage around one response's final, capped tiers, whose
 * rows are all eligible.
 *
 * An ineligible ancestor ends its chain: nothing above it is listed. Reads are
 * batched per ancestor level and never per row. They name only tier rows and
 * their ancestors, so their number and size do not grow with the sessions those
 * have created.
 */
export function resolveInboxLineage(
  tierIds: readonly string[],
  reads: InboxLineageReads,
): InboxLineage {
  const tiers = new Set(tierIds);
  const creators = new Map<string, string>();
  const ancestors = new Set<string>();
  let level: readonly string[] = [...tiers];
  for (let depth = 0; level.length; depth++) {
    const found = reads.creatorsOf(level);
    for (const [child, creator] of found) creators.set(child, creator);
    if (depth === MAX_ANCESTOR_DEPTH) break;
    // Each session is visited once, which also ends cycles.
    const unseen = [...new Set(found.values())].filter(
      (id) => !tiers.has(id) && !ancestors.has(id),
    );
    const eligible = unseen.length ? reads.eligible(unseen) : new Set<string>();
    level = unseen.filter((id) => eligible.has(id));
    for (const id of level) ancestors.add(id);
  }

  const hidden = new Map(
    tiers.size ? reads.childTotals([...tiers, ...ancestors]) : [],
  );
  for (const id of tiers) {
    const creator = creators.get(id);
    const total = creator === undefined ? undefined : hidden.get(creator);
    if (creator !== undefined && total !== undefined)
      hidden.set(creator, total - 1);
  }

  return {
    creators,
    // Stable order keeps an unrelated tier reorder out of live update diffs.
    ancestorIds: [...ancestors].sort(),
    hiddenChildCounts: Object.fromEntries(
      [...hidden]
        .filter(([, count]) => count > 0)
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
  };
}

/** Callers pass this only after `readsCreatedSessionParents` allows it. */
export interface CreatedSessionSource extends CreatedSessionParentSource {
  createdSessionCandidates(
    creatorIds: readonly string[],
  ): ReadonlyMap<string, readonly string[]>;
}

/**
 * Lineage reads for the compatibility walk, which holds every eligible session
 * but no maintained totals: these read the listed creators' created sessions.
 */
export function walkedLineageReads(
  source: CreatedSessionSource,
  eligibleIds: { has(id: string): boolean },
): InboxLineageReads {
  const eligible = (ids: Iterable<string>) =>
    new Set([...ids].filter((id) => eligibleIds.has(id)));
  return {
    creatorsOf: (ids) => source.createdSessionParents(ids),
    eligible,
    childTotals: (creatorIds) => {
      // Archived children usually dominate; drop them before checking evidence.
      const children = eligible(
        [...source.createdSessionCandidates(creatorIds).values()].flat(),
      );
      const wanted = new Set(creatorIds);
      const totals = new Map<string, number>();
      for (const creator of source
        .createdSessionParents([...children])
        .values())
        if (wanted.has(creator))
          totals.set(creator, (totals.get(creator) ?? 0) + 1);
      return totals;
    },
  };
}
