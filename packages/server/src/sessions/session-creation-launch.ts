import {
  RECAP_MODES,
  PROMPT_SUGGESTION_MODES,
  SESSION_SANDBOX_LEVELS,
  parseSessionInboxVisibility,
  parseSessionLabels,
} from "@yep-anywhere/shared";
import { routerIdError } from "../services/router-launch-selection.js";
import {
  parseApiClient,
  parseBootInstructions,
} from "./session-boot-instructions.js";
import type { ModelSettings } from "../supervisor/model-settings.js";

/** Submitted launch choices; credentials and current authorization stay live. */
export type CreationLaunchSnapshot = Pick<
  ModelSettings,
  | "model"
  | "clientName"
  | "routerId"
  | "routerAccountId"
  | "routerPoolId"
  | "routerPolicy"
  | "routerClaudeAiConnectors"
  | "routerAllowCredits"
  | "routerSessionSize"
  | "machineControl"
  | "globalInstructions"
  | "permissions"
  | "recapMode"
  | "recapAfterSeconds"
  | "promptSuggestionMode"
  | "helperSideModel"
  | "compactAtContextPercent"
  | "compactAtContextWindow"
  | "forceYaOrchestratedCompaction"
  | "claudeAutoCompactPercentOverride"
  | "sandboxLevel"
  | "sandboxNetworkFirewall"
  | "sandboxStateKey"
  | "apiClient"
  | "title"
  | "labels"
  | "inboxVisibility"
  | "bootInstructions"
> & {
  schemaVersion: 1;
  runtimeOwner?: "local" | "host";
};

type CreationLaunchInput = ModelSettings & {
  schemaVersion?: number;
  runtimeOwner?: "local" | "host";
};

function assertCreatableLaunch(input: CreationLaunchInput): void {
  if (
    !input ||
    (input.schemaVersion !== undefined && input.schemaVersion !== 1)
  )
    throw new Error("Invalid saved launch options");
  if (
    input.executor !== undefined ||
    input.remoteEnv !== undefined ||
    input.computerControl
  )
    throw new Error("Retired execution options cannot create a session");
  if (
    input.resumeMode !== undefined ||
    input.resumeSessionAt !== undefined ||
    input.resumeDropsTurn !== undefined
  )
    throw new Error("New session creation cannot contain resume options");
  const routerError = routerIdError(input);
  if (routerError) throw new Error(routerError);
}

/** Text, boolean and numeric options, each checked for its type. */
function copyScalarOptions(
  input: CreationLaunchInput,
  result: CreationLaunchSnapshot,
): void {
  for (const key of [
    "model",
    "clientName",
    "routerId",
    "routerAccountId",
    "routerPoolId",
    "routerPolicy",
    "helperSideModel",
    "globalInstructions",
    "sandboxStateKey",
    "title",
  ] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "string")
      throw new Error("Invalid saved launch text option");
    if (
      key === "sandboxStateKey" &&
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)
    )
      throw new Error("Invalid saved sandbox state key");
    result[key] = value;
  }
  for (const key of [
    "machineControl",
    "routerClaudeAiConnectors",
    "routerAllowCredits",
    "forceYaOrchestratedCompaction",
    "sandboxNetworkFirewall",
  ] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean")
      throw new Error("Invalid saved launch boolean option");
    result[key] = value;
  }
  for (const key of [
    "recapAfterSeconds",
    "compactAtContextPercent",
    "compactAtContextWindow",
    "claudeAutoCompactPercentOverride",
  ] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      throw new Error("Invalid saved launch numeric option");
    result[key] = value;
  }
}

function snapshotPermissions(
  rules: NonNullable<ModelSettings["permissions"]>,
): NonNullable<CreationLaunchSnapshot["permissions"]> {
  if (!rules || typeof rules !== "object" || Array.isArray(rules))
    throw new Error("Invalid saved permission rules");
  const permissions: NonNullable<CreationLaunchSnapshot["permissions"]> = {};
  for (const key of ["allow", "deny"] as const) {
    if (rules[key] === undefined) continue;
    if (
      !Array.isArray(rules[key]) ||
      !rules[key].every((value) => typeof value === "string")
    )
      throw new Error("Invalid saved permission patterns");
    permissions[key] = [...rules[key]];
  }
  return permissions;
}

/** Rebuild an allowlist rather than serializing runtime/provider option objects. */
export function snapshotCreationLaunch(
  input: CreationLaunchInput,
): CreationLaunchSnapshot {
  assertCreatableLaunch(input);
  const result: CreationLaunchSnapshot = { schemaVersion: 1 };
  if (input.runtimeOwner !== undefined) {
    if (input.runtimeOwner !== "local" && input.runtimeOwner !== "host")
      throw new Error("Invalid saved runtime owner");
    result.runtimeOwner = input.runtimeOwner;
  }
  copyScalarOptions(input, result);
  if (input.routerSessionSize !== undefined) {
    if (
      !(["small", "standard", "large"] as const).includes(
        input.routerSessionSize,
      ) ||
      !input.routerPoolId
    )
      throw new Error("Invalid saved router session size");
    result.routerSessionSize = input.routerSessionSize;
  }
  if (input.recapMode !== undefined) {
    if (!RECAP_MODES.includes(input.recapMode))
      throw new Error("Invalid saved recap mode");
    result.recapMode = input.recapMode;
  }
  if (input.promptSuggestionMode !== undefined) {
    if (!PROMPT_SUGGESTION_MODES.includes(input.promptSuggestionMode))
      throw new Error("Invalid saved suggestion mode");
    result.promptSuggestionMode = input.promptSuggestionMode;
  }
  const apiClient = parseApiClient(input.apiClient);
  if (apiClient) result.apiClient = apiClient;
  const labels = parseSessionLabels(input.labels);
  if (labels?.length) result.labels = labels;
  const inboxVisibility = parseSessionInboxVisibility(input.inboxVisibility);
  if (inboxVisibility && inboxVisibility !== "default")
    result.inboxVisibility = inboxVisibility;
  const bootInstructions = parseBootInstructions(input.bootInstructions);
  if (bootInstructions) result.bootInstructions = bootInstructions;
  if (input.sandboxLevel !== undefined) {
    if (!SESSION_SANDBOX_LEVELS.includes(input.sandboxLevel))
      throw new Error("Invalid saved sandbox level");
    result.sandboxLevel = input.sandboxLevel;
  }
  if (input.permissions !== undefined)
    result.permissions = snapshotPermissions(input.permissions);
  return result;
}
