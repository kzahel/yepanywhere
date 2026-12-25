import { levelFor } from "../auth/limitedUserPolicy.js";
import type { Principal } from "../auth/principal.js";
import type { ApiCreator } from "./command-contracts.js";
import type { Operation } from "./contracts.js";
import { CoreApiError } from "./errors.js";

/** Established by the receiving authenticator, never by operation JSON. */
export interface PeerPrincipal {
  kind: "peer";
  serverId: string;
  credentialId: string;
  credentialGeneration?: number;
  allProjects?: true;
  projects: readonly string[];
  operations: readonly string[];
  sourceSessionId: string | null;
  sourceLaunchId: string | null;
  signal: AbortSignal;
  assertActive(): void;
  assertAuthority?(): void;
}
export type ApiPrincipal = Principal | PeerPrincipal;

export function assertPeerOperation(
  caller: ApiPrincipal,
  operation: Operation,
) {
  if (caller.kind !== "peer") return;
  caller.assertActive();
  if (!caller.operations.includes(operation))
    throw new CoreApiError("forbidden", "Peer operation is not granted", 403);
}

export function peerProject(caller: PeerPrincipal, projectId: string) {
  caller.assertActive();
  return caller.allProjects === true || caller.projects.includes(projectId);
}

export function peerCreator(caller: PeerPrincipal): ApiCreator {
  caller.assertActive();
  return {
    serverId: caller.serverId,
    sessionId: caller.sourceSessionId,
    launchId: caller.sourceLaunchId,
    principal: { kind: "peer" },
    authentication: {
      credentialId: caller.credentialId,
      generation: caller.credentialGeneration,
      sessionAttribution: "source-attested",
    },
  };
}

/** The creator a peer's credential proves; other callers are named by launch. */
export function authenticatedCreator(
  caller: ApiPrincipal,
): ApiCreator | undefined {
  return caller.kind === "peer" ? peerCreator(caller) : undefined;
}

export function projectVisible(caller: ApiPrincipal, projectId: string) {
  if (caller.kind === "superuser") return true;
  return caller.kind === "peer"
    ? peerProject(caller, projectId)
    : levelFor(caller.grants, projectId) !== "none";
}

/** Ends a peer's wait when its credential does, not only its request. */
export function callerSignal(caller: ApiPrincipal, signal?: AbortSignal) {
  return caller.kind === "peer"
    ? AbortSignal.any([caller.signal, ...(signal ? [signal] : [])])
    : signal;
}
