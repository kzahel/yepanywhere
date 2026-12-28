import { SPEECH_RELAY_CHANNEL } from "@yep-anywhere/shared";
import type { DeviceBridgeService } from "./device/DeviceBridgeService.js";
import type { NativePushService } from "./push/NativePushService.js";
import type { RemoteAccessService } from "./remote-access/index.js";
import { getServerCompatibilityInfo } from "./routes/version.js";
import type { RelayConnectionRegistry } from "./routes/relay-connection-registry.js";
import type { createAcceptRelayConnection } from "./routes/ws-relay.js";
import { isProviderRuntimeHostAvailable } from "./sdk/providers/provider-runtime-host.js";
import type {
  InstallService,
  RelayClientService,
  ServerSettingsService,
} from "./services/index.js";
import type { SpeechBackendRegistry } from "./services/voice/registry.js";

/** The caller whose request changed the relay configuration. */
interface RelayChangeCaller {
  /** Set for a caller on a relay socket, which closes itself once answered. */
  relayConnectionId?: string;
}

export type SyncRelayConnection = (caller?: RelayChangeCaller) => Promise<void>;

/**
 * Returns the function that starts, restarts or stops the relay clients to
 * match the current config. Starting waits on other work, so each call
 * supersedes the ones still waiting: a start begun before the relay was turned
 * off can never connect it again.
 */
export function createRelayConnectionSync({
  remoteAccessService,
  relayClientService,
  relaySpeechClientService,
  relayConnections,
  installService,
  nativePushService,
  serverSettingsService,
  speechBackendRegistry,
  deviceBridgeService,
  getAcceptRelayConnection,
}: {
  remoteAccessService: Pick<
    RemoteAccessService,
    "getActiveRelayConfig" | "getRelayConfig"
  >;
  relayClientService: Pick<RelayClientService, "start" | "stop">;
  relaySpeechClientService: Pick<RelayClientService, "start" | "stop">;
  /** Logins the relay already handed over; its clients no longer own them. */
  relayConnections: RelayConnectionRegistry;
  installService: Pick<InstallService, "getInstallId">;
  nativePushService: Pick<NativePushService, "version">;
  serverSettingsService: Pick<ServerSettingsService, "getSetting">;
  speechBackendRegistry: Pick<SpeechBackendRegistry, "enabledIds">;
  deviceBridgeService: Pick<DeviceBridgeService, "hasBinary"> | undefined;
  /** Read when a client starts: startup defines the handler late. */
  getAcceptRelayConnection: () => ReturnType<
    typeof createAcceptRelayConnection
  >;
}): SyncRelayConnection {
  let generation = 0;

  const stopRelay = (caller: RelayChangeCaller) => {
    relayClientService.stop();
    relaySpeechClientService.stop();
    // Disabling Remote Access keeps logins already established, over the relay
    // too (topics/security.md). Having no relay at all ends them.
    if (!remoteAccessService.getRelayConfig())
      relayConnections.closeAll(caller.relayConnectionId);
  };

  return async (caller = {}) => {
    const current = ++generation;
    if (!remoteAccessService.getActiveRelayConfig()) {
      stopRelay(caller);
      return;
    }
    const compatibility = await getServerCompatibilityInfo({
      browserSettingsBackupAvailable: true,
      securityClientAuditAvailable: true,
      nativePush: nativePushService.version(),
      getDeviceBridgeState: () => {
        if (!deviceBridgeService) return "unavailable";
        return deviceBridgeService.hasBinary() ? "available" : "downloadable";
      },
      isDeviceBridgeEnabled: () =>
        serverSettingsService.getSetting("deviceBridgeEnabled") ?? false,
      providerHostControlAvailable: isProviderRuntimeHostAvailable(),
      isLiveWorktreeMonitoringEnabled: () =>
        serverSettingsService.getSetting("liveWorktreeMonitoringEnabled"),
    });
    if (current !== generation) return;
    const relayConfig = remoteAccessService.getActiveRelayConfig();
    if (!relayConfig) {
      stopRelay(caller);
      return;
    }
    const registration = {
      relayUrl: relayConfig.url,
      username: relayConfig.username,
      installId: installService.getInstallId(),
      appVersion: compatibility.appVersion,
      resumeProtocolVersion: compatibility.resumeProtocolVersion,
      renderProtocolVersion: compatibility.renderProtocolVersion,
      remoteCompatibilityLevel: compatibility.remoteCompatibilityLevel,
      capabilities: compatibility.capabilities,
      onRelayConnection: getAcceptRelayConnection(),
    };
    relayClientService.start({
      ...registration,
      onStatusChange: (status) => {
        console.log(`[Relay] Status: ${status}`);
      },
    });
    if (speechBackendRegistry.enabledIds().length > 0) {
      relaySpeechClientService.start({
        ...registration,
        channel: SPEECH_RELAY_CHANNEL,
        onStatusChange: (status) => {
          console.log(`[Relay speech] Status: ${status}`);
        },
      });
    } else {
      relaySpeechClientService.stop();
    }
  };
}
