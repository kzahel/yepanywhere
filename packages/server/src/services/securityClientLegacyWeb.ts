/**
 * Legacy web clients: browser profiles without a continuity key, projected
 * into the security-client list from profile, session, push and connection
 * records.
 */

import type {
  LegacyWebSecurityClientDescriptor,
  SecurityClientSummary,
  SecurityEventClientSnapshot,
} from "@yep-anywhere/shared";
import type { StoredSubscription } from "../push/types.js";
import type { RemoteSessionService } from "../remote-access/RemoteSessionService.js";
import type { BrowserProfileService } from "./BrowserProfileService.js";
import type { ConnectedBrowsersService } from "./ConnectedBrowsersService.js";
import type { PersistedSecurityClientState } from "./securityClientState.js";

const LEGACY_WEB_CLIENT_PREFIX = "legacy-web:";

/** The one PushService method used here; importing the class forms a cycle. */
interface PushSubscriptionSource {
  getSubscriptions(): Record<string, StoredSubscription>;
}

interface LegacyWebClientSources {
  browserProfileService?: BrowserProfileService;
  connectedBrowsers?: ConnectedBrowsersService;
  pushService?: PushSubscriptionSource;
  remoteSessionService: RemoteSessionService;
  state: PersistedSecurityClientState;
  nowIso: () => string;
}

export function legacyWebClients({
  browserProfileService,
  connectedBrowsers,
  pushService,
  remoteSessionService,
  state,
  nowIso,
}: LegacyWebClientSources): SecurityClientSummary[] {
  if (!browserProfileService && !connectedBrowsers && !pushService) {
    return [];
  }
  const profiles = browserProfileService?.getProfiles() ?? [];
  const sessions = remoteSessionService
    .listSessions()
    .filter((session) => session.browserProfileId);
  const subscriptions = pushService?.getSubscriptions() ?? {};
  const connectedIds = connectedBrowsers?.getConnectedBrowserProfileIds() ?? [];
  const ids = new Set<string>([
    ...profiles.map((profile) => profile.browserProfileId),
    ...sessions.flatMap((session) =>
      session.browserProfileId ? [session.browserProfileId] : [],
    ),
    ...Object.keys(subscriptions),
    ...connectedIds,
  ]);

  return [...ids]
    .filter(
      (browserProfileId) =>
        !state.revokedLegacyBrowserProfiles[browserProfileId],
    )
    .map((browserProfileId) => {
      const profile = profiles.find(
        (candidate) => candidate.browserProfileId === browserProfileId,
      );
      const profileSessions = sessions.filter(
        (session) => session.browserProfileId === browserProfileId,
      );
      const subscription = subscriptions[browserProfileId];
      const ownerLabel = state.legacyOwnerLabels[browserProfileId];
      const latestOrigin = profile?.origins
        .slice()
        .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))[0];
      const latestSession = profileSessions
        .slice()
        .sort((a, b) => b.lastUsed.localeCompare(a.lastUsed))[0];
      const descriptor: LegacyWebSecurityClientDescriptor = {
        installationId: browserProfileId,
        deviceClass: "browser",
        appName: "Yep Anywhere Web",
        supportedProofs: [],
        ...((latestOrigin?.origin ?? latestSession?.origin)
          ? { origin: latestOrigin?.origin ?? latestSession?.origin }
          : {}),
        ...((latestOrigin?.userAgent ??
        latestSession?.userAgent ??
        subscription?.userAgent)
          ? {
              userAgent:
                latestOrigin?.userAgent ??
                latestSession?.userAgent ??
                subscription?.userAgent,
            }
          : {}),
      };
      const createdAt = earliestTimestamp(
        [
          profile?.createdAt,
          subscription?.createdAt,
          ...profileSessions.map((session) => session.createdAt),
        ],
        nowIso,
      );
      const lastSeenAt = latestTimestamp(
        [
          profile?.lastActiveAt,
          subscription?.createdAt,
          ...profileSessions.flatMap((session) => [
            session.lastUsed,
            session.lastConnectedAt,
          ]),
        ],
        nowIso,
      );
      return {
        clientId: legacyWebClientId(browserProfileId),
        kind: "legacy-web",
        reportedLabel: subscription?.deviceName ?? "Web browser",
        ownerLabel,
        displayLabel: ownerLabel ?? subscription?.deviceName ?? "Web browser",
        descriptorVersion: 0,
        descriptor,
        assurance: "authenticated-session",
        proofs: [],
        createdAt,
        lastSeenAt,
        descriptorUpdatedAt: lastSeenAt,
        activeConnectionCount:
          connectedBrowsers?.getTabCount(browserProfileId) ?? 0,
        sessions: profileSessions.map(
          ({
            sessionId,
            createdAt: sessionCreatedAt,
            lastUsed,
            lastConnectedAt,
          }) => ({
            sessionId,
            createdAt: sessionCreatedAt,
            lastUsed,
            lastConnectedAt,
          }),
        ),
        push: {
          enabled: !!subscription,
          ...(subscription ? { updatedAt: subscription.createdAt } : {}),
        },
        legacyBrowserProfileId: browserProfileId,
      };
    });
}

function legacyWebClientId(browserProfileId: string): string {
  return `${LEGACY_WEB_CLIENT_PREFIX}${Buffer.from(browserProfileId).toString("base64url")}`;
}

export function legacyClientSnapshot(
  client: SecurityClientSummary,
): SecurityEventClientSnapshot {
  const descriptor = client.descriptor;
  return {
    kind: "legacy-web",
    reportedLabel: client.reportedLabel,
    ownerLabel: client.ownerLabel,
    deviceClass: descriptor.deviceClass,
    manufacturer:
      "manufacturer" in descriptor ? descriptor.manufacturer : undefined,
    model: "model" in descriptor ? descriptor.model : undefined,
    appName: descriptor.appName,
    appVersion: descriptor.appVersion ?? "unknown",
    origin: "origin" in descriptor ? descriptor.origin : undefined,
  };
}

function earliestTimestamp(
  values: Array<string | undefined>,
  nowIso: () => string,
): string {
  return extremeTimestamp(values, "earliest", nowIso);
}

function latestTimestamp(
  values: Array<string | undefined>,
  nowIso: () => string,
): string {
  return extremeTimestamp(values, "latest", nowIso);
}

function extremeTimestamp(
  values: Array<string | undefined>,
  direction: "earliest" | "latest",
  nowIso: () => string,
): string {
  const valid = values.filter(
    (value): value is string => !!value && !Number.isNaN(Date.parse(value)),
  );
  if (valid.length === 0) return nowIso();
  return valid.sort((a, b) =>
    direction === "earliest" ? a.localeCompare(b) : b.localeCompare(a),
  )[0]!;
}
