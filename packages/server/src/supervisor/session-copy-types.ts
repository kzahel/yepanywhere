import { lostWorktree } from "../core-api/worktree-target.js";
import type { EffectiveSessionLaunchSettingsValue } from "../metadata/index.js";
import type {
  ProviderForkResult,
  ProviderForkBoundary,
} from "../sdk/providers/types.js";
import type { prepareProviderSessionSandbox } from "./provider-launch-admission.js";
import { RouterUnavailable } from "../services/AgentAuthRouter.js";
import type { SessionLaunchOptions } from "./session-launch-contract.js";
import type { SuccessorLaunchOverrides } from "./sessionLaunchInheritance.js";
import type {
  ProviderName,
  SessionSandboxLevel,
  UrlProjectId,
} from "@yep-anywhere/shared";

/** A transcript copy and the settings its first launch starts from. */
export interface SessionCopyResult
  extends Pick<ProviderForkResult, "gatewayRoute"> {
  sessionId: string;
  entries?: number;
  sandboxStateKey?: string;
  sessionSandbox?: Awaited<ReturnType<typeof prepareProviderSessionSandbox>>;
  launchSettings: EffectiveSessionLaunchSettingsValue;
}

export interface SessionCopyOptions {
  sessionId: string;
  /** Recoverable planned continuation; copy itself sends no native user turn. */
  initialPrompt?: string;
  creation?: NonNullable<SessionLaunchOptions["creation"]>;
  projectPath: string;
  /** The project whose worktree `projectPath` is, for a copy that stays there. */
  worktreeOf?: UrlProjectId;
  /** As `worktreeOf`, also when only a link said so; checked, never filed. */
  worktreeOwner?: UrlProjectId;
  /** Project to list the copy under; also saves its record at any level. */
  workingProjectId?: UrlProjectId;
  providerName?: ProviderName;
  upToMessageId?: string;
  boundary?: ProviderForkBoundary;
  title?: string;
  /** Explicit helper/successor choices; all other fields inherit. */
  launchOverrides?: SuccessorLaunchOverrides;
  /** Frozen source settings for a multi-stage fork job. */
  launchSettings?: EffectiveSessionLaunchSettingsValue;
  sandboxLevel?: SessionSandboxLevel;
  sandboxNetworkFirewall?: boolean;
  sandboxStateKey?: string;
}

export class ForkSettingsPersistenceError extends Error {
  readonly status: number;
  constructor(
    readonly sessionId: string,
    cause: unknown,
    message = "A transcript child was created, but its settings could not be saved. The source is unchanged.",
  ) {
    super(message, { cause });
    this.name = "ForkSettingsPersistenceError";
    this.status =
      cause instanceof RouterUnavailable || lostWorktree(cause) ? 409 : 500;
  }
}
