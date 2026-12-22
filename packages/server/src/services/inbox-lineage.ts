import type { CreatedSessionParentSource } from "../sessions/created-session-parent-read.js";

/** Ancestor hops above a tier row; deeper creators stay unlisted. */
const MAX_ANCESTOR_DEPTH = 8;

/** Callers pass this only after `readsCreatedSessionParents` allows it. */
export interface InboxLineageSource extends CreatedSessionParentSource {
  createdSessionCandidates(
    creatorIds: readonly string[],
  ): ReadonlyMap<string, readonly string[]>;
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
 * Same-host creation lineage around one response's final, capped tiers.
 *
 * `selectEligible` returns the given ids that are not archived and lie within
 * the response's project scope. An ineligible ancestor ends its chain: nothing
 * above it is listed. Reads are batched per ancestor level and never per row,
 * and only sessions related to a tier row are examined.
 */
export function resolveInboxLineage(
  tierIds: readonly string[],
  source: InboxLineageSource,
  selectEligible: (ids: readonly string[]) => ReadonlySet<string>,
): InboxLineage {
  const tiers = new Set(tierIds);
  const creators = new Map<string, string>();
  const ancestors = new Set<string>();
  let level: readonly string[] = [...tiers];
  for (let depth = 0; level.length; depth++) {
    const found = source.createdSessionParents(level);
    for (const [child, creator] of found) creators.set(child, creator);
    if (depth === MAX_ANCESTOR_DEPTH) break;
    // Each session is visited once, which also ends cycles.
    const unseen = [...new Set(found.values())].filter(
      (id) => !tiers.has(id) && !ancestors.has(id),
    );
    const eligible = unseen.length ? selectEligible(unseen) : new Set<string>();
    level = unseen.filter((id) => eligible.has(id));
    for (const id of level) ancestors.add(id);
  }

  const candidates = new Set<string>();
  for (const children of source
    .createdSessionCandidates([...tiers, ...ancestors])
    .values())
    for (const id of children) if (!tiers.has(id)) candidates.add(id);
  // Archived children usually dominate; drop them before checking evidence.
  const hidden = candidates.size ? [...selectEligible([...candidates])] : [];
  const counts = new Map<string, number>();
  if (hidden.length)
    for (const creator of source.createdSessionParents(hidden).values())
      if (tiers.has(creator) || ancestors.has(creator))
        counts.set(creator, (counts.get(creator) ?? 0) + 1);

  return {
    creators,
    // Stable order keeps an unrelated tier reorder out of live update diffs.
    ancestorIds: [...ancestors].sort(),
    hiddenChildCounts: Object.fromEntries(
      [...counts].sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
  };
}
