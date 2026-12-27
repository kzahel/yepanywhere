/**
 * Prompt markers and replies shared by the multi-host workspace E2E and its
 * server preload (`multi-host-scenario-preload.ts`). Kept apart so the
 * Playwright process never loads server modules.
 */
export const FLEET_LAUNCH_SCENARIO = "[scenario:fleet-launch]";
export const MULTI_HOST_APPROVAL_SCENARIO = "[scenario:approval]";
export const MULTI_HOST_STREAM_SCENARIO = "[scenario:stream]";
export const MULTI_HOST_HELD_SCENARIO = "[scenario:held]";
export const MULTI_HOST_APPROVAL_DONE = "Synthetic approval complete";
export const MULTI_HOST_STREAM_PARTIAL = "Streaming synthetic turn";
export const MULTI_HOST_REPLY = "Synthetic multi-host reply";
