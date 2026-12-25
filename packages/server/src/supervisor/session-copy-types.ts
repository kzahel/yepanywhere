import type { EffectiveSessionLaunchSettingsValue } from "../metadata/index.js";
import type { ProviderForkResult } from "../sdk/providers/types.js";
import type { prepareProviderSessionSandbox } from "./provider-launch-admission.js";

/** A transcript copy and the settings its first launch starts from. */
export interface SessionCopyResult
  extends Pick<ProviderForkResult, "gatewayRoute"> {
  sessionId: string;
  entries?: number;
  sandboxStateKey?: string;
  sessionSandbox?: Awaited<ReturnType<typeof prepareProviderSessionSandbox>>;
  launchSettings: EffectiveSessionLaunchSettingsValue;
}
