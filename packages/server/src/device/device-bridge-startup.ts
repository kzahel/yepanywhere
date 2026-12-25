import { DeviceBridgeService } from "./DeviceBridgeService.js";
import { detectAdb } from "./adb.js";

/** Detect ADB and create emulator bridge service (lazy start). */
export async function createDeviceBridgeIfAvailable(
  dataDir: string,
): Promise<DeviceBridgeService | undefined> {
  const adbPath = await detectAdb();
  let deviceBridgeService: DeviceBridgeService | undefined;
  if (adbPath) {
    deviceBridgeService = new DeviceBridgeService({
      adbPath,
      dataDir,
    });
    console.log(`[DeviceBridge] ADB detected at ${adbPath}`);
    if (deviceBridgeService.hasBinary()) {
      console.log(
        "[DeviceBridge] Sidecar binary found (will start on first use)",
      );
    } else {
      console.log(
        "[DeviceBridge] Sidecar binary not found (feature disabled until binary is available)",
      );
    }
  } else {
    console.log(
      "[DeviceBridge] ADB not found, device bridge streaming disabled",
    );
  }
  return deviceBridgeService;
}
