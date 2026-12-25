import { SPEECH_RELAY_CHANNEL } from "@yep-anywhere/shared";
import type { DeviceBridgeService } from "./device/DeviceBridgeService.js";
import type { NativePushService } from "./push/NativePushService.js";
import type { RemoteAccessService } from "./remote-access/index.js";
import { getServerCompatibilityInfo } from "./routes/version.js";
import type { createAcceptRelayConnection } from "./routes/ws-relay.js";
import { isProviderRuntimeHostAvailable } from "./sdk/providers/provider-runtime-host.js";
import type {
  InstallService,
  RelayClientService,
  ServerSettingsService,
} from "./services/index.js";
import type { SpeechBackendRegistry } from "./services/voice/registry.js";

/** Start, restart or stop the relay clients to match the current config. */
export async function syncRelayConnection({
  remoteAccessService,
  relayClientService,
  relaySpeechClientService,
  installService,
  nativePushService,
  serverSettingsService,
  speechBackendRegistry,
  deviceBridgeService,
  getAcceptRelayConnection,
}: {
  remoteAccessService: RemoteAccessService;
  relayClientService: RelayClientService;
  relaySpeechClientService: RelayClientService;
  installService: InstallService;
  nativePushService: NativePushService;
  serverSettingsService: ServerSettingsService;
  speechBackendRegistry: SpeechBackendRegistry;
  deviceBridgeService: DeviceBridgeService | undefined;
  /** Read when a client starts: startup defines the handler late. */
  getAcceptRelayConnection: () => ReturnType<
    typeof createAcceptRelayConnection
  >;
}): Promise<void> {
  const relayConfig = remoteAccessService.getActiveRelayConfig();
  if (relayConfig?.url && relayConfig?.username) {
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
    relayClientService.start({
      relayUrl: relayConfig.url,
      username: relayConfig.username,
      installId: installService.getInstallId(),
      appVersion: compatibility.appVersion,
      resumeProtocolVersion: compatibility.resumeProtocolVersion,
      renderProtocolVersion: compatibility.renderProtocolVersion,
      remoteCompatibilityLevel: compatibility.remoteCompatibilityLevel,
      capabilities: compatibility.capabilities,
      onRelayConnection: getAcceptRelayConnection(),
      onStatusChange: (status) => {
        console.log(`[Relay] Status: ${status}`);
      },
    });
    if (speechBackendRegistry.enabledIds().length > 0) {
      relaySpeechClientService.start({
        relayUrl: relayConfig.url,
        username: relayConfig.username,
        installId: installService.getInstallId(),
        channel: SPEECH_RELAY_CHANNEL,
        appVersion: compatibility.appVersion,
        resumeProtocolVersion: compatibility.resumeProtocolVersion,
        renderProtocolVersion: compatibility.renderProtocolVersion,
        remoteCompatibilityLevel: compatibility.remoteCompatibilityLevel,
        capabilities: compatibility.capabilities,
        onRelayConnection: getAcceptRelayConnection(),
        onStatusChange: (status) => {
          console.log(`[Relay speech] Status: ${status}`);
        },
      });
    } else {
      relaySpeechClientService.stop();
    }
  } else {
    relayClientService.stop();
    relaySpeechClientService.stop();
  }
}
