import {
  getRelayDebugEnabled,
  getRemoteLogCollectionEnabled,
} from "../../hooks/useDeveloperMode";

function isDebugLogEnabled(): boolean {
  return (
    import.meta.env.DEV ||
    getRemoteLogCollectionEnabled() ||
    getRelayDebugEnabled()
  );
}

/**
 * Lifecycle narration that keeps production consoles quiet.
 *
 * Production emits only while Browser Diagnostics or Relay Debug Logging is on:
 * ClientLogCollector captures `console.log`, so a DEV-only gate would leave
 * remote log collection without connection history on real devices.
 */
export function debugLog(...args: unknown[]): void {
  if (isDebugLogEnabled()) console.log(...args);
}
