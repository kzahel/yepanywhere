import { parseYaSessionId } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { PeerAccessManager } from "../peer-api/manager.js";
import type { DiscoverySqliteService } from "../storage/discovery-sqlite.js";
import type { ProviderObservationCallbacks } from "../watcher/ProviderSessionWatcherRegistry.js";
import type { EventBus } from "../watcher/index.js";
import { wireProviderObservations } from "../watcher/provider-observation-wiring.js";
import { NestedHarnessRelationshipService } from "./NestedHarnessRelationshipService.js";
import { ProviderChildRelationshipService } from "./ProviderChildRelationshipService.js";
import type { SessionRelationshipWriter } from "./SessionRelationshipWriter.js";
import type { AuthorizedRelationshipSource } from "./authorized-relationship-source.js";
import { createSessionRelationshipRead } from "./session-relationship-read.js";
import { reconcileSessionRelationships } from "./session-relationship-reconciliation.js";

/** The AppOptions values the relationship services read. */
interface SessionRelationshipServiceOptions
  extends Pick<
    ProviderObservationCallbacks,
    "subscribeProviderObservationReady" | "subscribeNativeProviderFileChanges"
  > {
  eventBus?: EventBus;
  peerAccess?: PeerAccessManager;
  sessionMetadataService?: SessionMetadataService;
}

interface SessionRelationshipServiceDeps {
  discoverySqlite: DiscoverySqliteService;
  publicServerId: string;
  authorizedRelationships: AuthorizedRelationshipSource;
  sessionRelationships: SessionRelationshipWriter;
  sessionReadLifetime: AbortController;
  /** Reconciliation calls this later, once the receipt store exists. */
  resolveReceiptId: (id: string) => string;
}

/**
 * The session relationship graph's operator read, its restart reconciliation,
 * and the provider-child and nested-harness observers that feed it. The caller
 * closes them; the reconciliation promise never rejects.
 */
export function createSessionRelationshipServices(
  options: SessionRelationshipServiceOptions,
  {
    discoverySqlite,
    publicServerId,
    authorizedRelationships,
    sessionRelationships,
    sessionReadLifetime,
    resolveReceiptId,
  }: SessionRelationshipServiceDeps,
) {
  const relationshipRead = options.sessionMetadataService
    ? createSessionRelationshipRead({
        serverId: publicServerId,
        source: (scope) => authorizedRelationships.scoped(() => scope),
        identities: options.sessionMetadataService.identities,
        metadata: options.sessionMetadataService,
        peers: options.peerAccess,
        signal: sessionReadLifetime.signal,
      })
    : undefined;
  const relationshipReconciliation = reconcileSessionRelationships(
    discoverySqlite.getDatabase(),
    sessionRelationships,
    sessionReadLifetime.signal,
    resolveReceiptId,
  ).catch((error) => {
    getLogger().error(
      { event: "session_relationship_reconciliation_failed", error },
      "Session relationship reconciliation stopped; retained progress will resume on restart",
    );
  });
  const providerChildRelationships = new ProviderChildRelationshipService(
    discoverySqlite.getDatabase(),
    publicServerId,
    ({ sessionId }) =>
      options.eventBus?.emit({
        type: "session-metadata-changed",
        sessionId,
        timestamp: new Date().toISOString(),
      }),
    (error) =>
      getLogger().debug(
        { event: "provider_child_observation_failed", error },
        "Provider child observation unavailable",
      ),
    () => sessionRelationships.index,
    Date.now,
    (id) => options.peerAccess?.creatorPeerMetadata(id),
  );
  const harnessRelationships = new NestedHarnessRelationshipService(
    discoverySqlite.getDatabase(),
    sessionRelationships,
    options.sessionMetadataService?.identities,
    (sessionId) =>
      options.eventBus?.emit({
        type: "session-metadata-changed",
        sessionId,
        timestamp: new Date().toISOString(),
      }),
    (error) =>
      getLogger().debug(
        { event: "nested_harness_observation_unavailable", error },
        "Nested harness evidence unavailable",
      ),
    (sessionId) => {
      const metadata = options.sessionMetadataService;
      const admission = metadata?.creations.admissionForSession(
        parseYaSessionId(sessionId),
      );
      return (
        admission && {
          ...admission,
          confined:
            metadata!.getMetadata(sessionId)?.sandboxLevel !== "none" ||
            metadata!.getMetadata(sessionId)?.sandboxEverConfined !== false,
        }
      );
    },
  );
  const providerObservations = wireProviderObservations(
    options,
    providerChildRelationships,
    harnessRelationships,
  );
  return {
    relationshipRead,
    relationshipReconciliation,
    providerChildRelationships,
    harnessRelationships,
    providerObservations,
  };
}
