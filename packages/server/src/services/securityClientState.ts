/**
 * Persisted security-client state: the owner-only record shapes kept in
 * security-clients.json and the validation that rejects a malformed file.
 */

import {
  AndroidSecurityClientDescriptorSchema,
  DesktopSecurityClientDescriptorSchema,
  IosSecurityClientDescriptorSchema,
  SECURITY_CLIENT_KEY_PROTOCOL,
  SECURITY_CLIENT_MAX_OBSERVATIONS,
  SECURITY_EVENT_MAX_ENTRIES,
  SECURITY_EVENT_MAX_FAILURE_ENTRIES,
  SecurityClientDescriptorSchema,
  SecurityClientKindSchema,
  WebSecurityClientDescriptorSchema,
  type SecurityClientAuditEvent,
  type SecurityClientDescriptor,
  type SecurityClientKind,
  type SecurityClientProofSummary,
  type SecurityClientPublicPushState,
  type SecurityEvent,
} from "@yep-anywhere/shared";
import { importP256PublicKey } from "./securityClientContinuityProof.js";

const CURRENT_VERSION = 1;
export const MAX_CLIENT_RECORDS = 200;

interface StoredContinuityProof extends SecurityClientProofSummary {
  type: "continuity-key";
  protocol: typeof SECURITY_CLIENT_KEY_PROTOCOL;
  publicKeySpki: string;
}

export interface StoredSecurityClient {
  clientId: string;
  username: string;
  kind: SecurityClientKind;
  reportedLabel: string;
  ownerLabel?: string;
  descriptorVersion: number;
  descriptor: SecurityClientDescriptor;
  descriptorDigest: string;
  proofs: StoredContinuityProof[];
  createdAt: string;
  lastSeenAt: string;
  descriptorUpdatedAt: string;
  revokedAt?: string;
  lastAuthenticationMethod?: "srp-full" | "srp-resume";
  lastTransport?: "direct" | "relay";
  lastPeerAddress?: string;
  events: SecurityClientAuditEvent[];
  nativePush?: StoredNativePushSubscription;
}

/** Private owner-only state; sendSecret must never enter a public projection. */
export interface StoredNativePushSubscription
  extends SecurityClientPublicPushState {
  enabled: true;
  brokerUrl: string;
  subscriptionId: string;
  sendSecret: string;
  privacyMode: "generic";
  updatedAt: string;
  destinations?: { sessionId: string; projectId: string }[];
}

function isStoredNativePush(
  value: unknown,
): value is StoredNativePushSubscription {
  if (!isRecord(value)) return false;
  if (
    value.enabled !== true ||
    value.privacyMode !== "generic" ||
    typeof value.brokerUrl !== "string" ||
    !/^[A-Za-z0-9_-]{22}$/.test(String(value.subscriptionId)) ||
    !/^[A-Za-z0-9_-]{43}$/.test(String(value.sendSecret)) ||
    !isIsoTimestamp(value.updatedAt)
  )
    return false;
  try {
    const url = new URL(value.brokerUrl);
    return (
      url.protocol === "https:" &&
      url.origin === value.brokerUrl &&
      ["lastTestAt", "lastDeliveryAt", "lastFailureAt"].every(
        (key) => value[key] === undefined || isIsoTimestamp(value[key]),
      ) &&
      (value.destinations === undefined ||
        (Array.isArray(value.destinations) &&
          value.destinations.length <= 64 &&
          value.destinations.every(
            (row) =>
              isRecord(row) &&
              typeof row.sessionId === "string" &&
              typeof row.projectId === "string" &&
              /^[A-Za-z0-9_-]{1,128}$/.test(row.sessionId) &&
              /^[A-Za-z0-9_-]{1,2048}$/.test(row.projectId),
          )))
    );
  } catch {
    return false;
  }
}

interface RegistrationIndexEntry {
  clientId: string;
  keyFingerprint: string;
  bodyDigest: string;
}

export interface PersistedSecurityClientState {
  version: number;
  clients: Record<string, StoredSecurityClient>;
  registrationRequests: Record<string, RegistrationIndexEntry>;
  legacyOwnerLabels: Record<string, string>;
  revokedLegacyBrowserProfiles: Record<string, string>;
  securityEvents: SecurityEvent[];
}

export function emptyState(): PersistedSecurityClientState {
  return {
    version: CURRENT_VERSION,
    clients: {},
    registrationRequests: {},
    legacyOwnerLabels: {},
    revokedLegacyBrowserProfiles: {},
    securityEvents: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function isStoredProof(value: unknown): value is StoredContinuityProof {
  if (!isRecord(value)) return false;
  if (
    typeof value.proofId !== "string" ||
    value.type !== "continuity-key" ||
    value.protocol !== SECURITY_CLIENT_KEY_PROTOCOL ||
    !["active", "retired", "revoked"].includes(String(value.status)) ||
    ![
      "authenticated-session",
      "client-key-verified",
      "hardware-attested",
      "platform-attested",
    ].includes(String(value.assurance)) ||
    typeof value.publicKeySpki !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(String(value.keyFingerprint)) ||
    !isIsoTimestamp(value.addedAt) ||
    (value.lastVerifiedAt !== undefined &&
      !isIsoTimestamp(value.lastVerifiedAt))
  ) {
    return false;
  }
  try {
    return (
      importP256PublicKey(value.publicKeySpki).fingerprint ===
      value.keyFingerprint
    );
  } catch {
    return false;
  }
}

function isClientAuditEvent(value: unknown): value is SecurityClientAuditEvent {
  if (!isRecord(value)) return false;
  return (
    typeof value.eventId === "string" &&
    [
      "registered",
      "checked-in",
      "descriptor-changed",
      "owner-label-changed",
      "continuity-proof-failed",
      "push-enabled",
      "push-disabled",
      "push-tested",
      "push-delivered",
      "push-failed",
      "resume-session-evicted",
      "revoked",
    ].includes(String(value.type)) &&
    isIsoTimestamp(value.timestamp)
  );
}

function isSecurityEvent(value: unknown): value is SecurityEvent {
  if (!isRecord(value)) return false;
  return (
    typeof value.eventId === "string" &&
    [
      "client-registered",
      "client-owner-label-changed",
      "client-revoked",
      "client-pruned",
      "srp-full-succeeded",
      "srp-full-failed",
      "continuity-proof-failed",
      "resume-session-evicted",
    ].includes(String(value.type)) &&
    isIsoTimestamp(value.timestamp)
  );
}

function isStoredClient(value: unknown): value is StoredSecurityClient {
  if (!isRecord(value)) return false;
  const kind = SecurityClientKindSchema.safeParse(value.kind);
  const descriptor = SecurityClientDescriptorSchema.safeParse(value.descriptor);
  return (
    typeof value.clientId === "string" &&
    typeof value.username === "string" &&
    kind.success &&
    typeof value.reportedLabel === "string" &&
    value.descriptorVersion === 1 &&
    descriptor.success &&
    descriptorMatchesKind(kind.data, descriptor.data) &&
    typeof value.descriptorDigest === "string" &&
    Array.isArray(value.proofs) &&
    value.proofs.length > 0 &&
    value.proofs.every(isStoredProof) &&
    isIsoTimestamp(value.createdAt) &&
    isIsoTimestamp(value.lastSeenAt) &&
    isIsoTimestamp(value.descriptorUpdatedAt) &&
    (value.revokedAt === undefined || isIsoTimestamp(value.revokedAt)) &&
    Array.isArray(value.events) &&
    value.events.length <= SECURITY_CLIENT_MAX_OBSERVATIONS &&
    value.events.every(isClientAuditEvent) &&
    (value.nativePush === undefined || isStoredNativePush(value.nativePush))
  );
}

function isRegistrationIndexEntry(
  value: unknown,
): value is RegistrationIndexEntry {
  return (
    isRecord(value) &&
    typeof value.clientId === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(String(value.keyFingerprint)) &&
    /^[A-Za-z0-9_-]{43}$/.test(String(value.bodyDigest))
  );
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isBoundedRecordOf<Entry>(
  record: unknown,
  isEntry: (value: unknown) => value is Entry,
): record is Record<string, Entry> {
  if (!isRecord(record)) return false;
  const entries = Object.values(record);
  return entries.length <= MAX_CLIENT_RECORDS && entries.every(isEntry);
}

export function parseState(
  value: unknown,
): PersistedSecurityClientState | null {
  if (!isRecord(value) || value.version !== CURRENT_VERSION) return null;
  const {
    clients,
    registrationRequests,
    legacyOwnerLabels,
    revokedLegacyBrowserProfiles,
    securityEvents,
  } = value;
  if (
    !isBoundedRecordOf(clients, isStoredClient) ||
    !isBoundedRecordOf(registrationRequests, isRegistrationIndexEntry) ||
    !isBoundedRecordOf(legacyOwnerLabels, isString) ||
    !isBoundedRecordOf(revokedLegacyBrowserProfiles, isIsoTimestamp) ||
    !Array.isArray(securityEvents) ||
    securityEvents.length > SECURITY_EVENT_MAX_ENTRIES ||
    !securityEvents.every(isSecurityEvent) ||
    securityEvents.filter(securityEventIsFailure).length >
      SECURITY_EVENT_MAX_FAILURE_ENTRIES
  ) {
    return null;
  }
  for (const entry of Object.values(registrationRequests)) {
    const client = clients[entry.clientId];
    if (
      !client?.proofs.some(
        (proof) => proof.keyFingerprint === entry.keyFingerprint,
      )
    ) {
      return null;
    }
  }
  return {
    ...value,
    version: CURRENT_VERSION,
    clients,
    registrationRequests,
    legacyOwnerLabels,
    revokedLegacyBrowserProfiles,
    securityEvents,
  };
}

export function descriptorMatchesKind(
  kind: SecurityClientKind,
  descriptor: SecurityClientDescriptor,
): boolean {
  switch (kind) {
    case "android-native":
      return AndroidSecurityClientDescriptorSchema.safeParse(descriptor)
        .success;
    case "web":
      return WebSecurityClientDescriptorSchema.safeParse(descriptor).success;
    case "desktop-macos":
    case "desktop-windows":
    case "desktop-linux":
      return DesktopSecurityClientDescriptorSchema.safeParse(descriptor)
        .success;
    case "ios-native":
      return IosSecurityClientDescriptorSchema.safeParse(descriptor).success;
  }
}

export function securityEventIsFailure(event: SecurityEvent): boolean {
  return (
    event.type === "srp-full-failed" || event.type === "continuity-proof-failed"
  );
}
