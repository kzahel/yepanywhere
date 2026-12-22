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

/** Most parents kept while an incomplete catalog withholds some of them. */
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

/**
 * The lineage to keep beside `tiers`. A complete response replaces it. An
 * incomplete one keeps earlier facts for sessions it did not report.
 */
export function acceptInboxLineage(
  previous: InboxLineage | undefined,
  snapshot: Pick<
    InboxResponse,
    "catalog" | "parents" | "hiddenChildCounts" | InboxTier
  >,
  tiers: Record<InboxTier, readonly string[]>,
): InboxLineage {
  const incoming: InboxLineage = {
    ...EMPTY_INBOX_LINEAGE,
    ...inboxLineageFields(snapshot),
  };
  if (snapshot.catalog?.complete !== false || !previous) return incoming;
  const parents = Object.fromEntries(
    Object.entries({ ...previous.parents, ...incoming.parents })
      // Incoming parents first, so the cap drops only fallback rows.
      .sort(
        ([a], [b]) =>
          Number(Object.hasOwn(incoming.parents, b)) -
          Number(Object.hasOwn(incoming.parents, a)),
      )
      .slice(0, MAX_FALLBACK_PARENTS),
  );
  const observed = new Set([
    ...Object.keys(incoming.parents),
    ...INBOX_TIERS.flatMap((tier) =>
      snapshot[tier].map((item) => item.sessionId),
    ),
  ]);
  const shown = new Set([
    ...Object.keys(parents),
    ...INBOX_TIERS.flatMap((tier) => tiers[tier]),
  ]);
  return {
    parents,
    hiddenChildCounts: {
      ...Object.fromEntries(
        Object.entries(previous.hiddenChildCounts).filter(
          ([id]) => shown.has(id) && !observed.has(id),
        ),
      ),
      ...incoming.hiddenChildCounts,
    },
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
