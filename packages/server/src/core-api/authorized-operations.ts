import {
  operationIds,
  readOperationIds,
  type ApiLaunchContext,
  type Operation,
} from "./contracts.js";
import type { ApiPrincipal, PeerPrincipal } from "./peer-policy.js";
import { isScheduleOperation } from "./schedule-handlers.js";
import { isWaitOperation } from "./session-wait-handlers.js";
import type { CoreApiSources } from "./sources.js";

type AuthoritySources = Pick<
  CoreApiSources,
  "commands" | "managementEnabled" | "schedules" | "sessionWaits"
>;

/** Refused to a limited user, including the reads among them. */
const operatorOperations: readonly Operation[] = [
  "inbox",
  "followInbox",
  "receipt",
  "selection",
  "providerUsage",
  "relationships",
  "createSession",
  "resumeSession",
  "uploadAttachment",
  "createInput",
  "inputs",
  "cancelInput",
  "respond",
  "cancel",
  "stop",
  "switchRouterAccount",
  "updateSessionMetadata",
  "followReceipt",
  "waits",
  "createWait",
  "updateWait",
  "resolveWait",
];

/** A peer needs `session` as well, because these read the session they change. */
const sessionReadingPeerOperations: readonly Operation[] = [
  "switchRouterAccount",
  "resumeSession",
  "updateSessionMetadata",
  "createSchedule",
  "updateSchedule",
  "createWait",
  "updateWait",
  "resolveWait",
];

/** The operations `access` reports this caller may use now. */
export function authorizedOperations(
  caller: ApiPrincipal,
  launch: ApiLaunchContext | undefined,
  sources: AuthoritySources,
): Operation[] {
  return operationIds.filter((id) => {
    if (isScheduleOperation(id))
      return Boolean(
        sources.schedules?.authorized(caller, launch) &&
          (caller.kind !== "peer" || peerGranted(caller, id)),
      );
    if (isWaitOperation(id)) {
      if (!sources.sessionWaits) return false;
      // A bound launch always has its own session to use them on.
      if (caller.kind === "superuser" && launch) return Boolean(launch.id);
    }
    if (caller.kind === "peer")
      return (
        peerGranted(caller, id) &&
        (readOperationIds.includes(id) || Boolean(sources.commands?.enabled()))
      );
    if (caller.kind !== "superuser" && operatorOperations.includes(id))
      return false;
    if (readOperationIds.includes(id)) return true;
    return Boolean(
      (sources.managementEnabled?.() ?? sources.commands?.enabled()) &&
        (!launch || (launch.management && launch.id)),
    );
  });
}

function peerGranted(caller: PeerPrincipal, id: Operation) {
  return (
    caller.operations.includes(id) &&
    (!sessionReadingPeerOperations.includes(id) ||
      caller.operations.includes("session"))
  );
}
