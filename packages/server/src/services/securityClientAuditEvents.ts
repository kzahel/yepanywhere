/**
 * Bounded security-client audit history: per-client observations, the global
 * security-event ledger, and the client snapshot its events retain.
 */

import {
  SECURITY_CLIENT_MAX_OBSERVATIONS,
  SECURITY_EVENT_ANCHOR_RETENTION_MS,
  SECURITY_EVENT_MAX_ENTRIES,
  SECURITY_EVENT_MAX_FAILURE_ENTRIES,
  type SecurityClientAuditEvent,
  type SecurityEvent,
  type SecurityEventClientSnapshot,
} from "@yep-anywhere/shared";
import {
  securityEventIsFailure,
  type StoredSecurityClient,
} from "./securityClientState.js";

const FAILURE_COALESCE_MS = 15 * 60 * 1000;

function securityEventIsProtectedAnchor(event: SecurityEvent): boolean {
  return event.type === "client-registered" || event.type === "client-revoked";
}

export function appendClientEvent(
  client: StoredSecurityClient,
  event: SecurityClientAuditEvent,
): void {
  if (event.type === "continuity-proof-failed") {
    const previous = client.events.at(-1);
    if (
      previous?.type === event.type &&
      previous.transport === event.transport &&
      previous.peerAddress === event.peerAddress &&
      Date.parse(event.timestamp) - Date.parse(previous.timestamp) <=
        FAILURE_COALESCE_MS
    ) {
      previous.firstOccurredAt ??= previous.timestamp;
      previous.timestamp = event.timestamp;
      previous.count = (previous.count ?? 1) + 1;
      return;
    }
  }
  client.events.push(event);
  if (client.events.length > SECURITY_CLIENT_MAX_OBSERVATIONS) {
    client.events.splice(
      0,
      client.events.length - SECURITY_CLIENT_MAX_OBSERVATIONS,
    );
  }
}

export function appendSecurityEvent(
  securityEvents: SecurityEvent[],
  event: SecurityEvent,
  now: () => Date,
  requiredAnchor = false,
): boolean {
  if (securityEventIsFailure(event)) {
    const existing = [...securityEvents]
      .reverse()
      .find(
        (candidate) =>
          candidate.type === event.type &&
          candidate.clientId === event.clientId &&
          candidate.transport === event.transport &&
          candidate.peerAddress === event.peerAddress &&
          Date.parse(event.timestamp) - Date.parse(candidate.timestamp) <=
            FAILURE_COALESCE_MS,
      );
    if (existing) {
      existing.firstOccurredAt ??= existing.timestamp;
      existing.timestamp = event.timestamp;
      existing.count = (existing.count ?? 1) + 1;
      return true;
    }
    const failures = securityEvents.filter(securityEventIsFailure);
    if (failures.length >= SECURITY_EVENT_MAX_FAILURE_ENTRIES) {
      const oldestFailure = securityEvents.findIndex(securityEventIsFailure);
      if (oldestFailure >= 0) securityEvents.splice(oldestFailure, 1);
    }
  }

  while (securityEvents.length >= SECURITY_EVENT_MAX_ENTRIES) {
    const cutoff = now().getTime() - SECURITY_EVENT_ANCHOR_RETENTION_MS;
    const evictable = securityEvents.findIndex(
      (candidate) =>
        !securityEventIsProtectedAnchor(candidate) ||
        Date.parse(candidate.timestamp) < cutoff,
    );
    if (evictable < 0) return !requiredAnchor;
    securityEvents.splice(evictable, 1);
  }
  securityEvents.push(event);
  return true;
}

export function clientSnapshot(
  client: StoredSecurityClient,
): SecurityEventClientSnapshot {
  const descriptor = client.descriptor;
  const continuityProof =
    client.proofs.find(
      (proof) => proof.type === "continuity-key" && proof.status === "active",
    ) ?? client.proofs.find((proof) => proof.type === "continuity-key");
  return {
    kind: client.kind,
    reportedLabel: client.reportedLabel,
    ownerLabel: client.ownerLabel,
    deviceClass: descriptor.deviceClass,
    manufacturer:
      "manufacturer" in descriptor ? descriptor.manufacturer : undefined,
    model: "model" in descriptor ? descriptor.model : undefined,
    appName: descriptor.appName,
    appVersion: descriptor.appVersion,
    origin: "origin" in descriptor ? descriptor.origin : undefined,
    keyFingerprint: continuityProof?.keyFingerprint,
  };
}
