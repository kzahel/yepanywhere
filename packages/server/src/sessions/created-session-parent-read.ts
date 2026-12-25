import { isYaSessionId } from "@yep-anywhere/shared";
import type { Principal } from "../auth/principal.js";
import {
  relationshipResourceKey,
  type SessionRelationshipStore,
} from "./SessionRelationshipStore.js";
import type { RelationshipResource } from "./session-relationship-records.js";

/** Anchors per bulk read; each anchor's own incoming seek is separately limited. */
const ANCHOR_BATCH = 64;

/**
 * Creator ids are operator provenance, like the relationships route: limited
 * principals receive no graph facts through summaries either.
 * See topics/session-relationships.md#operator-http-projection.
 */
export function readsCreatedSessionParents(principal: Principal): boolean {
  return principal.kind === "superuser";
}

/** The profile relationship reader routes already receive. */
export interface CreatedSessionParentSource {
  createdSessionParents(
    sessionIds: readonly string[],
  ): ReadonlyMap<string, string>;
}

/** Optional detail field; empty for unauthorized principals or no creator. */
export function createdSessionParentField(
  source: CreatedSessionParentSource | undefined,
  principal: Principal,
  sessionId: string,
): { createdBySessionId?: string } {
  if (!source || !readsCreatedSessionParents(principal)) return {};
  const creator = source.createdSessionParents([sessionId]).get(sessionId);
  return creator ? { createdBySessionId: creator } : {};
}

/** One batch read for a list page; returns the input when nothing applies. */
export function withCreatedSessionParents<
  T extends { id: string; createdBySessionId?: string },
>(
  items: T[],
  source: CreatedSessionParentSource | undefined,
  principal: Principal,
): T[] {
  if (!source || !items.length || !readsCreatedSessionParents(principal))
    return items;
  const creators = source.createdSessionParents(items.map((item) => item.id));
  if (!creators.size) return items;
  return items.map((item) => {
    const creator = creators.get(item.id);
    return creator ? { ...item, createdBySessionId: creator } : item;
  });
}

/**
 * Local YA creators of local YA sessions, from accepted `created_session`
 * SQL facts only: no receipts, provider reads or identity adoption. Reuses the
 * store's lazy batch statements (one incoming page and one evidence read per
 * 64 sessions), so a summary page never issues a per-row query.
 *
 * A creator is returned only when it is a session on `serverId` with active
 * `local-authenticated` evidence and is the anchor's only such creator; a
 * peer's session id is never presented in this server's namespace, and an
 * ambiguous set is withheld rather than guessed.
 */
export function readCreatedSessionParents(
  store: SessionRelationshipStore,
  serverId: string,
  sessionIds: readonly string[],
): Map<string, string> {
  const result = new Map<string, string>();
  const ids = [...new Set(sessionIds.filter((id) => isYaSessionId(id)))];
  if (!ids.length) return result;
  const reader = store.batch();
  for (let offset = 0; offset < ids.length; offset += ANCHOR_BATCH) {
    const anchors = ids
      .slice(offset, offset + ANCHOR_BATCH)
      .map((sessionId) => ({
        sessionId,
        resource: {
          kind: "session",
          serverId,
          sessionId,
        } satisfies RelationshipResource,
      }));
    // Two edges distinguish a unique creator from an ambiguous one.
    const pages = reader.pages(anchors, "incoming", "created_session", 2);
    const candidates = anchors.map(({ sessionId, resource }) => {
      const page = pages.get(relationshipResourceKey(resource));
      const local = (page?.edges ?? []).filter(
        (edge) =>
          edge.source.kind === "session" &&
          edge.source.serverId === serverId &&
          edge.source.sessionId !== sessionId,
      );
      return { sessionId, local, complete: !page?.next };
    });
    const evidence = reader.evidence(
      candidates.flatMap(({ local }) => local.map((edge) => edge.id)),
    );
    for (const { sessionId, local, complete } of candidates) {
      const creators = new Set(
        local
          .filter((edge) =>
            (evidence.get(edge.id) ?? []).some(
              (entry) => entry.trust === "local-authenticated",
            ),
          )
          .map((edge) =>
            edge.source.kind === "session" ? edge.source.sessionId : "",
          ),
      );
      const [creator] = creators;
      if (complete && creators.size === 1 && creator)
        result.set(sessionId, creator);
    }
  }
  return result;
}

/**
 * Local sessions that active `created_session` edges name as created by each
 * local YA session, in one read. These are candidates only: evidence trust and
 * creator uniqueness are unchecked, so confirm each with
 * readCreatedSessionParents before presenting it.
 */
export function readCreatedSessionCandidates(
  store: SessionRelationshipStore,
  serverId: string,
  creatorIds: readonly string[],
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const sources = [
    ...new Set(creatorIds.filter((id) => isYaSessionId(id))),
  ].map(
    (sessionId): RelationshipResource => ({
      kind: "session",
      serverId,
      sessionId,
    }),
  );
  for (const { source, target } of store
    .batch()
    .targets(sources, "created_session")) {
    if (
      source.kind !== "session" ||
      target.kind !== "session" ||
      target.serverId !== serverId
    )
      continue;
    const children = result.get(source.sessionId) ?? [];
    children.push(target.sessionId);
    result.set(source.sessionId, children);
  }
  return result;
}
