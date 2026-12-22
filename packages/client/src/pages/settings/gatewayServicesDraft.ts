/**
 * The gateway services editor's draft, and how a saved list folds into it.
 *
 * A service's id is itself editable, so nothing here may treat it as the
 * entry's identity while it is being typed. Each draft entry has a key instead,
 * which never leaves the client.
 */

import type { GatewayService } from "@yep-anywhere/shared";

export interface DraftEntry {
  /** Stays with the entry through renames, moves and saves; never reused. */
  readonly key: string;
  readonly service: GatewayService;
}

export interface ServicesDraft {
  readonly entries: readonly DraftEntry[];
  /** The default entry, which stays the default while its id is retyped. */
  readonly defaultKey: string | undefined;
}

/** The list as the server states it. */
export interface SavedServices {
  readonly services: readonly GatewayService[];
  readonly defaultId: string | undefined;
}

let createdKeys = 0;

export function createDraftEntry(service: GatewayService): DraftEntry {
  createdKeys += 1;
  return { key: `gateway-service-${createdKeys}`, service };
}

export function sameServices(
  left: readonly GatewayService[],
  right: readonly GatewayService[],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function draftServices(
  draft: Pick<ServicesDraft, "entries">,
): GatewayService[] {
  return draft.entries.map((entry) => entry.service);
}

/** The default entry's current id, or undefined when it is not in the list. */
export function draftDefaultId(draft: ServicesDraft): string | undefined {
  return draft.entries.find((entry) => entry.key === draft.defaultKey)?.service
    .id;
}

/**
 * A saved list as draft entries, each keeping the key it has in `known`.
 *
 * An id no longer in `known` was either added or renamed elsewhere. An entry
 * left over at the same URL is taken to be the renamed one, so another client's
 * rename does not remount an entry being used here.
 */
export function keySavedServices(
  saved: SavedServices,
  known?: ServicesDraft,
): ServicesDraft {
  const unclaimed = [...(known?.entries ?? [])];
  const claimKey = (
    matches: (service: GatewayService) => boolean,
  ): string | undefined => {
    const index = unclaimed.findIndex((entry) => matches(entry.service));
    return index < 0 ? undefined : unclaimed.splice(index, 1)[0]!.key;
  };
  // Every id match claims its key before any URL match can take it.
  const keysById = saved.services.map(({ id }) =>
    claimKey((service) => service.id === id),
  );
  const entries = saved.services.map((service, index) => {
    const key =
      keysById[index] ?? claimKey((other) => other.url === service.url);
    return key ? { key, service } : createDraftEntry(service);
  });
  return {
    entries,
    defaultKey: entries.find((entry) => entry.service.id === saved.defaultId)
      ?.key,
  };
}

/**
 * Fold a saved services list into the draft, entry by entry.
 *
 * `base` is what the draft agreed with when it was last in step with the
 * server: the snapshot the latest save sent, or the saved list it last took.
 * An entry untouched since then takes the saved copy; an entry changed since
 * (typed into while its save was in flight) keeps the draft, so a save that
 * did not contain a keystroke can never replace it. A draft with no change
 * at all takes the saved list whole, including entries added or removed
 * elsewhere.
 *
 * Returns the merged draft and the base for the next merge.
 */
export function mergeSavedServices(
  draft: ServicesDraft,
  base: ServicesDraft,
  saved: SavedServices,
): { draft: ServicesDraft; base: ServicesDraft } {
  const untouched = sameServices(draftServices(draft), draftServices(base));
  const next = keySavedServices(saved, untouched ? draft : base);
  const defaultKey =
    draft.defaultKey === base.defaultKey ? next.defaultKey : draft.defaultKey;
  if (untouched) {
    return { draft: { entries: next.entries, defaultKey }, base: next };
  }
  const baseByKey = new Map(base.entries.map((entry) => [entry.key, entry]));
  const nextByKey = new Map(next.entries.map((entry) => [entry.key, entry]));
  return {
    draft: {
      entries: draft.entries.map((entry) => {
        const before = baseByKey.get(entry.key);
        const after = nextByKey.get(entry.key);
        return before &&
          after &&
          sameServices([entry.service], [before.service])
          ? after
          : entry;
      }),
      defaultKey,
    },
    base: next,
  };
}
