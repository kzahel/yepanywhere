/**
 * The gateway services editor's draft, and how a saved list folds into it.
 *
 * A service's id is itself editable, so nothing here may treat it as the
 * entry's identity while it is being typed. Each draft entry has a key instead,
 * which never leaves the client.
 */

import {
  normalizeGatewayServiceUrl,
  type GatewayService,
} from "@yep-anywhere/shared";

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

/** Whether two lists configure the same, however their fields are ordered. */
export function sameServices(
  left: readonly GatewayService[],
  right: readonly GatewayService[],
): boolean {
  // The server answers with an entry's fields in its own order.
  const comparable = (services: readonly GatewayService[]) =>
    JSON.stringify(
      services.map((service) =>
        Object.entries(service)
          .filter(([, value]) => value !== undefined)
          .sort(([one], [other]) => (one < other ? -1 : 1)),
      ),
    );
  return comparable(left) === comparable(right);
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
 * Services as a settings write states them, with cleared fields left out.
 *
 * The settings serializer sends undefined as null to clear a top-level setting,
 * but the server rejects a list whose entries hold null.
 */
export function gatewayServicesPayload(
  services: readonly GatewayService[],
): GatewayService[] {
  return services.map((service) => {
    const payload = { ...service };
    for (const [field, value] of Object.entries(payload)) {
      if (value === undefined) Reflect.deleteProperty(payload, field);
    }
    return payload;
  });
}

function sameEndpoint(left: GatewayService, right: GatewayService): boolean {
  const url = normalizeGatewayServiceUrl(left.url);
  return url !== null && url === normalizeGatewayServiceUrl(right.url);
}

/**
 * A saved list as draft entries, each keeping the key it is known by.
 *
 * An id that `base` lacks may still be a known entry:
 * - one actually sent in an unconfirmed save (`sent`) under that id and URL,
 *   when a save reached the server but its answer did not reach here;
 * - one another client renamed, recognized by its URL. A URL that several
 *   entries share cannot tell them apart, so it identifies none of them.
 */
export function keySavedServices(
  saved: SavedServices,
  base?: ServicesDraft,
  sent?: readonly DraftEntry[],
): ServicesDraft {
  const known = base?.entries ?? [];
  const claimed = new Set<string>();
  const keys: (string | undefined)[] = saved.services.map(() => undefined);
  const claim = (
    candidates: readonly DraftEntry[],
    matches: (candidate: GatewayService, service: GatewayService) => boolean,
  ) => {
    saved.services.forEach((service, index) => {
      if (keys[index]) return;
      const match = candidates.find(
        (entry) => !claimed.has(entry.key) && matches(entry.service, service),
      );
      if (!match) return;
      keys[index] = match.key;
      claimed.add(match.key);
    });
  };
  claim(known, (candidate, service) => candidate.id === service.id);
  claim(
    sent ?? [],
    (candidate, service) =>
      candidate.id === service.id && sameEndpoint(candidate, service),
  );
  claim(
    known,
    (candidate, service) =>
      sameEndpoint(candidate, service) &&
      known.filter((entry) => sameEndpoint(entry.service, service)).length ===
        1 &&
      saved.services.filter((other) => sameEndpoint(other, service)).length ===
        1,
  );
  const entries = saved.services.map((service, index) => {
    const key = keys[index];
    return key ? { key, service } : createDraftEntry(service);
  });
  return {
    entries,
    defaultKey: entries.find((entry) => entry.service.id === saved.defaultId)
      ?.key,
  };
}

/** Every key of `lead` in its order, with the rest placed as in `follow`. */
function interleaveKeys(
  lead: readonly string[],
  follow: readonly string[],
): string[] {
  const keys = [...lead];
  follow.forEach((key, index) => {
    if (keys.includes(key)) return;
    const previous = follow
      .slice(0, index)
      .filter((other) => keys.includes(other))
      .at(-1);
    keys.splice(previous ? keys.indexOf(previous) + 1 : 0, 0, key);
  });
  return keys;
}

/**
 * Merge a saved services list with the draft's unsaved edits.
 *
 * `base` is what the draft agreed with when it was last in step with the
 * server: the snapshot the latest save sent, or the saved list it last took.
 * What differs from it was changed here and stays; everything else follows the
 * saved list.
 *
 * - An entry changed since then (typed into while its save was in flight) keeps
 *   the draft, so a save that did not contain a keystroke can never replace it.
 *   That holds even when the entry was removed elsewhere.
 * - Entries added or removed on either side are added or removed.
 * - The saved order is taken unless entries were moved here.
 * - The default is the one chosen here, if any, as long as it is still listed.
 *
 * Returns the merged draft and the base for the next merge.
 */
export function mergeSavedServices(
  draft: ServicesDraft,
  base: ServicesDraft,
  saved: SavedServices,
  sent?: readonly DraftEntry[],
): { draft: ServicesDraft; base: ServicesDraft } {
  const next = keySavedServices(saved, base, sent);
  const byKey = ({ entries }: ServicesDraft) =>
    new Map(entries.map((entry) => [entry.key, entry]));
  const draftByKey = byKey(draft);
  const baseByKey = byKey(base);
  const nextByKey = byKey(next);

  const merged = new Map<string, DraftEntry>();
  for (const entry of draft.entries) {
    const before = baseByKey.get(entry.key);
    const kept =
      before && sameServices([entry.service], [before.service])
        ? nextByKey.get(entry.key)
        : entry;
    if (kept) merged.set(entry.key, kept);
  }
  for (const entry of next.entries) {
    // One that `base` has and the draft lacks was removed here.
    if (!draftByKey.has(entry.key) && !baseByKey.has(entry.key)) {
      merged.set(entry.key, entry);
    }
  }

  const draftOrder = [...draftByKey.keys()];
  const baseOrder = [...baseByKey.keys()].filter((key) => draftByKey.has(key));
  const movedHere = draftOrder
    .filter((key) => baseByKey.has(key))
    .some((key, index) => key !== baseOrder[index]);
  const [lead, follow] = (
    movedHere
      ? [draftOrder, [...nextByKey.keys()]]
      : [[...nextByKey.keys()], draftOrder]
  ).map((keys) => keys.filter((key) => merged.has(key)));

  const chosenHere =
    draft.defaultKey !== base.defaultKey &&
    draft.defaultKey !== undefined &&
    merged.has(draft.defaultKey);
  const defaultKey = chosenHere ? draft.defaultKey : next.defaultKey;
  return {
    draft: {
      entries: interleaveKeys(lead!, follow!).map((key) => merged.get(key)!),
      defaultKey:
        defaultKey !== undefined && merged.has(defaultKey)
          ? defaultKey
          : undefined,
    },
    base: next,
  };
}
