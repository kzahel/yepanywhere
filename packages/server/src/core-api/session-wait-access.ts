import type { ApiLaunchContext } from "./contracts.js";
import { CoreApiError } from "./errors.js";
import { assertPeerOperation, type ApiPrincipal } from "./peer-policy.js";
import type { WaitOperation } from "./session-wait-contracts.js";

/** Who asks for waits, and what may widen their authority. */
export interface WaitReader {
  caller: ApiPrincipal;
  launch?: ApiLaunchContext;
  managementEnabled(): boolean;
  /** The canonical id behind a session's earlier one; identity when absent. */
  resolveId?(id: string): string;
}

function ownsSession(
  { launch, resolveId = (id) => id }: WaitReader,
  sessionId: string,
): boolean {
  if (!launch?.id) return false;
  return (
    launch.id === sessionId || resolveId(launch.id) === resolveId(sessionId)
  );
}

/**
 * Whether this caller may learn of a session's waits. The `waits` operation
 * and every projection of them (session detail, lists, follow, inbox) decide
 * by this one predicate.
 */
export function canReadWaits(reader: WaitReader, sessionId: string): boolean {
  const { caller, launch } = reader;
  if (caller.kind === "limited") return false;
  if (caller.kind === "peer") return caller.operations.includes("waits");
  if (!launch) return true;
  return (
    Boolean(launch.id && launch.management && reader.managementEnabled()) ||
    ownsSession(reader, sessionId)
  );
}

/**
 * A session's own launch may track its waits without a management grant: they
 * are notes about its own work and at most keep its own idle process. Any other
 * session needs the authority a session command does.
 */
export function assertWaitAccess(
  operation: WaitOperation,
  reader: WaitReader,
  sessionId: string,
): void {
  const { caller, launch } = reader;
  if (caller.kind === "limited")
    throw new CoreApiError(
      "forbidden",
      "Session waits require operator authority",
      403,
    );
  const mutation = operation !== "waits";
  assertPeerOperation(caller, operation);
  if (mutation) assertPeerOperation(caller, "session");
  if (caller.kind === "superuser" && launch) {
    if (!launch.id)
      throw new CoreApiError(
        "identity_pending",
        "Owning session is not bound yet",
        409,
      );
    if (ownsSession(reader, sessionId)) return;
    if (!canReadWaits(reader, sessionId))
      throw new CoreApiError(
        "forbidden",
        "Another session's waits require explicit management enablement and authority",
        403,
      );
  }
  if (mutation && !reader.managementEnabled())
    throw new CoreApiError(
      "forbidden",
      "Changing session waits requires explicit management enablement",
      403,
    );
}

/** A peer that keeps a process running needs the grant that could wake it. */
export function assertKeepAliveAccess(
  { caller }: WaitReader,
  keepAlive: boolean | undefined,
): void {
  if (keepAlive) assertPeerOperation(caller, "createInput");
}
