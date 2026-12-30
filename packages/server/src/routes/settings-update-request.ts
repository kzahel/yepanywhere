import {
  COMPOSER_STEER_TAKES,
  CODEX_CYBER_ACCESS_PROGRAMS,
  CODEX_PLAN_TOOL_MODES,
  CODEX_REASONING_SUMMARIES,
  DEFAULT_CLEARLOOP_INACTIVITY_SECONDS,
  DEFAULT_PROJECT_QUEUE_QUIET_SECONDS,
  DEFAULT_PROMPT_CACHE_KEEPALIVE_INACTIVITY_MINUTES,
  type LimitedUserInstructions,
  MAX_CLEARLOOP_INACTIVITY_SECONDS,
  MAX_PROJECT_QUEUE_QUIET_SECONDS,
  MAX_SUBAGENT_MAX_DEPTH,
  MIN_CLEARLOOP_INACTIVITY_SECONDS,
  MIN_SUBAGENT_MAX_DEPTH,
  PROMPT_CACHE_KEEPALIVE_MODES,
  clampClearloopInactivitySeconds,
  clampProjectQueueQuietSeconds,
  isCodexCyberAccessProgram,
  isCodexPlanToolMode,
  isCodexReasoningSummary,
  isHostAwakeBatteryFloorPercent,
  isHostAwakeMode,
  isIdleReapHours,
  isLoopbackGatewayUrl,
  isProjectQueueReadinessCommand,
  isSubagentMaxDepth,
  isValidGatewayServiceId,
  limitedUserInstructionsError,
  normalizeIdleReapHours,
  normalizeYaClientBaseUrl,
  normalizeYaClientBaseUrlFromShareViewerUrl,
  parseClaudeAdditionalModelSelections,
  parseClaudeSteerBackgroundBashSettings,
  parseGatewayServices,
  parseInstructionRestorationSettings,
  parseLongContextEffortWarningSettings,
  parseSpeechVoiceBackends,
  parseSteeringModeSettings,
} from "@yep-anywhere/shared";
import { parseMediaGallerySettings } from "@yep-anywhere/shared/media-gallery";
import type { Context } from "hono";
import {
  isAllowedHost,
  isAllowedOrigin,
  wouldAllowHost,
  wouldAllowOrigin,
} from "../middleware/allowed-hosts.js";
import {
  allowedHostsChangeImpact,
  refuseUnconfirmedImpact,
} from "../network/connection-impact.js";
import { getRequestConnectionPath } from "../network/connection-path.js";
import { parseRendezSettings } from "../services/rendez-settings.js";
import type {
  CodexUpdatePolicy,
  ServerSettingsService,
} from "../services/ServerSettingsService.js";
import type { ServerSettings } from "../services/server-settings.js";
import {
  CODEX_UPDATE_POLICIES,
  DEFAULT_SERVER_SETTINGS,
  MAX_SOURCE_REVIEW_RESPONSE_TURNS,
  MIN_SOURCE_REVIEW_RESPONSE_TURNS,
} from "../services/ServerSettingsService.js";
import {
  mergeClientDefaults,
  normalizeClaudeGatewayUrl,
  parseAgentContextHints,
  parseCacheMissBilling,
  parseClaudeAutoCompactPercentOverride,
  parseClaudeGatewayStartCommand,
  parseClientDefaults,
  parseFileAccess,
  parseHostAliasList,
  parseHostIdentity,
  parseLaunchModelNames,
  parseNewSessionDefaults,
  parseProjectBossSettings,
  parsePromptCacheKeepalive,
  parseSpeechAudioRetention,
} from "./settings-parsers.js";

type SettingsUpdates = Partial<ServerSettings>;

interface SettingsUpdateRequest {
  c: Context;
  /** As the client sent it: no field has its declared type until read. */
  body: SettingsUpdates;
  saved: Pick<ServerSettingsService, "getSetting">;
  /** Collects the accepted fields. */
  updates: SettingsUpdates;
}

/** Reads its fields from the body into `updates`, or returns the refusal. */
type SettingsFieldReader = (
  request: SettingsUpdateRequest,
) => Response | undefined;

type SettingKey = keyof ServerSettings;
type BooleanSettingKey = {
  [K in SettingKey]-?: boolean extends ServerSettings[K] ? K : never;
}[SettingKey];
type ClearableTextKey =
  | "allowedHosts"
  | "globalInstructions"
  | "lifecycleWebhookToken"
  | "lifecycleWebhookUrl"
  | "ollamaSystemPrompt"
  | "ollamaUrl";

function invalid(
  request: SettingsUpdateRequest,
  error: string | undefined,
): Response {
  return request.c.json({ error }, 400);
}

function isNullish(raw: unknown): raw is null | undefined {
  return raw === undefined || raw === null;
}

function isBlank(raw: unknown): raw is null | undefined | "" {
  return isNullish(raw) || raw === "";
}

/** A non-boolean value is ignored rather than refused. */
function lenientBoolean(key: BooleanSettingKey): SettingsFieldReader {
  return ({ body, updates }) => {
    const value = body[key];
    if (typeof value === "boolean") updates[key] = value;
    return undefined;
  };
}

function strictBoolean(key: BooleanSettingKey): SettingsFieldReader {
  return (request) => {
    if (!(key in request.body)) return undefined;
    const value = request.body[key];
    if (typeof value !== "boolean")
      return invalid(request, `${key} must be a boolean`);
    request.updates[key] = value;
    return undefined;
  };
}

/** Free-form text a blank value clears; other types are ignored. */
function clearableText(
  key: ClearableTextKey,
  maxLength?: number,
): SettingsFieldReader {
  return ({ body, updates }) => {
    if (!(key in body)) return undefined;
    const value = body[key];
    if (isBlank(value)) {
      updates[key] = undefined;
    } else if (typeof value === "string") {
      updates[key] = value.slice(0, maxLength);
    }
    return undefined;
  };
}

function guardedField<K extends SettingKey>(
  key: K,
  isValid: (raw: unknown) => raw is ServerSettings[K],
  error: string,
): SettingsFieldReader {
  return (request) => {
    if (!(key in request.body)) return undefined;
    const raw: unknown = request.body[key];
    if (!isValid(raw)) return invalid(request, error);
    request.updates[key] = raw;
    return undefined;
  };
}

/**
 * `parse` returns null for an invalid value and undefined to clear it. It also
 * gets the saved value, for a setting whose parts are saved one at a time.
 */
function parsedField<K extends SettingKey>(
  key: K,
  parse: (
    raw: unknown,
    saved: ServerSettings[K] | undefined,
  ) => ServerSettings[K] | null,
  error: string,
): SettingsFieldReader {
  return (request) => {
    if (!(key in request.body)) return undefined;
    const value = parse(request.body[key], request.saved.getSetting(key));
    if (value === null) return invalid(request, error);
    request.updates[key] = value;
    return undefined;
  };
}

/** Parses a guarded value that null returns to `resetValue`. */
function resettable<V>(isValid: (raw: unknown) => raw is V, resetValue?: V) {
  return (raw: unknown): V | undefined | null => {
    if (isNullish(raw)) return resetValue;
    return isValid(raw) ? raw : null;
  };
}

function oneOf<const V extends string>(...values: V[]) {
  return (raw: unknown): raw is V =>
    (values as readonly unknown[]).includes(raw);
}

function isSourceReviewResponseTurns(raw: unknown): raw is number {
  return (
    typeof raw === "number" &&
    Number.isInteger(raw) &&
    raw >= MIN_SOURCE_REVIEW_RESPONSE_TURNS &&
    raw <= MAX_SOURCE_REVIEW_RESPONSE_TURNS
  );
}

function isNonNegativeNumber(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0;
}

function isCodexVersion(raw: unknown): raw is string {
  return typeof raw === "string" && /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(raw);
}

/** Parses seconds in a range, where null restores the default. */
function secondsInRange(options: {
  min: number;
  max: number;
  clamp: (raw: unknown) => number | undefined;
  defaultSeconds: number;
}) {
  const { min, max, clamp, defaultSeconds } = options;
  return (raw: unknown): number | null => {
    if (isNullish(raw)) return defaultSeconds;
    if (
      typeof raw !== "number" ||
      !Number.isFinite(raw) ||
      raw < min ||
      raw > max
    )
      return null;
    return clamp(raw) ?? defaultSeconds;
  };
}

function parseDefaultGatewayServiceId(raw: unknown): string | undefined | null {
  if (isBlank(raw)) return undefined;
  return typeof raw === "string" && isValidGatewayServiceId(raw) ? raw : null;
}

const readMediaGallery: SettingsFieldReader = (request) => {
  if (!("mediaGallery" in request.body)) return undefined;
  const parsed = parseMediaGallerySettings(
    request.body.mediaGallery,
    request.saved.getSetting("mediaGallery"),
  );
  if (!parsed.value) return invalid(request, parsed.error);
  request.updates.mediaGallery = parsed.value;
  return undefined;
};

const readRendez: SettingsFieldReader = (request) => {
  if (!("rendez" in request.body)) return undefined;
  try {
    request.updates.rendez = parseRendezSettings(request.body.rendez);
  } catch (error) {
    return invalid(
      request,
      error instanceof Error ? error.message : String(error),
    );
  }
  return undefined;
};

/** Null is a saved value here (no readiness check), not a reset. */
const readProjectQueueReadinessCheck: SettingsFieldReader = (request) => {
  if (!("projectQueueReadinessCheck" in request.body)) return undefined;
  const command = request.body.projectQueueReadinessCheck;
  if (command === null) {
    request.updates.projectQueueReadinessCheck = null;
    return undefined;
  }
  if (!isProjectQueueReadinessCommand(command))
    return invalid(
      request,
      "projectQueueReadinessCheck must be null or an executable with string args (up to 128 args and 16 KiB total)",
    );
  request.updates.projectQueueReadinessCheck = {
    executable: command.executable,
    args: [...command.args],
  };
  return undefined;
};

function readClientBaseUrlFrom(
  request: SettingsUpdateRequest,
  key: "yaClientBaseUrl" | "publicShareViewerBaseUrl",
  normalize: (raw: string) => string,
  fallbackError: string,
): Response | undefined {
  const raw: unknown = request.body[key];
  let url: string | undefined;
  if (!isBlank(raw)) {
    if (typeof raw !== "string")
      return invalid(request, `${key} must be a string URL`);
    try {
      url = normalize(raw);
    } catch (error) {
      return invalid(
        request,
        error instanceof Error ? error.message : fallbackError,
      );
    }
  }
  request.updates.yaClientBaseUrl = url;
  request.updates.publicShareViewerBaseUrl = undefined;
  return undefined;
}

/** Either field sets the YA URL; the share viewer's is the legacy spelling. */
const readYaClientBaseUrl: SettingsFieldReader = (request) => {
  if ("yaClientBaseUrl" in request.body)
    return readClientBaseUrlFrom(
      request,
      "yaClientBaseUrl",
      normalizeYaClientBaseUrl,
      "Invalid YA URL",
    );
  if ("publicShareViewerBaseUrl" in request.body)
    return readClientBaseUrlFrom(
      request,
      "publicShareViewerBaseUrl",
      normalizeYaClientBaseUrlFromShareViewerUrl,
      "Invalid public share viewer URL",
    );
  return undefined;
};

const readChromeOsHosts: SettingsFieldReader = (request) => {
  if (!Array.isArray(request.body.chromeOsHosts)) return undefined;
  const { hosts, invalidHost } = parseHostAliasList(request.body.chromeOsHosts);
  if (invalidHost)
    return invalid(request, `Invalid ChromeOS host alias: ${invalidHost}`);
  request.updates.chromeOsHosts = hosts;
  return undefined;
};

const readAllowedHostsText = clearableText("allowedHosts");

/** Also refuses an unconfirmed change that would cut off this caller. */
const readAllowedHosts: SettingsFieldReader = (request) => {
  const { c, body, updates } = request;
  if (!("allowedHosts" in body)) return undefined;
  readAllowedHostsText(request);
  const requestHost = c.req.header("host");
  const refusal = refuseUnconfirmedImpact(
    c,
    allowedHostsChangeImpact(
      getRequestConnectionPath(c),
      c.req.header("origin"),
      {
        host: isAllowedHost,
        origin: (origin) => isAllowedOrigin(origin, requestHost),
      },
      {
        host: (host) => wouldAllowHost(host, updates.allowedHosts),
        origin: (origin) =>
          wouldAllowOrigin(origin, requestHost, updates.allowedHosts),
      },
    ),
  );
  return refusal ?? undefined;
};

const readLimitedUserInstructions: SettingsFieldReader = (request) => {
  if (!("limitedUserInstructions" in request.body)) return undefined;
  const raw: unknown = request.body.limitedUserInstructions;
  const error = limitedUserInstructionsError(raw);
  if (error) return invalid(request, error);
  request.updates.limitedUserInstructions = raw as LimitedUserInstructions;
  return undefined;
};

const readAgentContextHints: SettingsFieldReader = (request) => {
  if (!("agentContextHints" in request.body)) return undefined;
  const hints = parseAgentContextHints(
    request.body.agentContextHints,
    request.saved.getSetting("agentContextHints"),
  );
  if (hints === null)
    return invalid(request, "Invalid agentContextHints setting");
  request.updates.agentContextHints = hints;
  return undefined;
};

const readGatewayServices: SettingsFieldReader = (request) => {
  if (!("gatewayServices" in request.body)) return undefined;
  const services = parseGatewayServices(request.body.gatewayServices ?? []);
  if (!services)
    return invalid(
      request,
      "gatewayServices must be a list of services with a slug id, an http(s) URL, and valid optional API key, command, window, and toggle fields",
    );
  const loopbackViolation = services.find(
    (service) => service.serviceCommand && !isLoopbackGatewayUrl(service.url),
  );
  if (loopbackViolation)
    return invalid(
      request,
      `gatewayServices entry "${loopbackViolation.id}" has a service command but a non-loopback URL; YA only starts and stops services on localhost`,
    );
  request.updates.gatewayServices = services;
  return undefined;
};

const readClientDefaults: SettingsFieldReader = (request) => {
  if (!("clientDefaults" in request.body)) return undefined;
  const defaults = parseClientDefaults(request.body.clientDefaults);
  if (defaults === null)
    return invalid(request, "Invalid clientDefaults setting");
  request.updates.clientDefaults = mergeClientDefaults(
    request.saved.getSetting("clientDefaults"),
    defaults,
  );
  return undefined;
};

/** In reading order: the first refusal answers a body with several errors. */
const SETTINGS_FIELD_READERS: readonly SettingsFieldReader[] = [
  readMediaGallery,
  readRendez,
  guardedField(
    "projectDirectoryStorage",
    oneOf("app-data", "project"),
    "projectDirectoryStorage must be app-data or project",
  ),
  guardedField(
    "toolResultMediaPreservation",
    oneOf("on-demand", "preserve"),
    "toolResultMediaPreservation must be on-demand or preserve",
  ),
  lenientBoolean("serviceWorkerEnabled"),
  lenientBoolean("persistRemoteSessionsToDisk"),
  lenientBoolean("clientLogCollectionRequested"),
  lenientBoolean("approvalAuditLogEnabled"),
  lenientBoolean("agentServerAccessEnabled"),
  lenientBoolean("agentApiEnabled"),
  lenientBoolean("agentApiCommandGuideEnabled"),
  lenientBoolean("agentApiManagementEnabled"),
  lenientBoolean("agentApiSchedulingEnabled"),
  lenientBoolean("publicSharesEnabled"),
  lenientBoolean("limitedUsersEnabled"),
  strictBoolean("agentSessionsWithoutMcp"),
  strictBoolean("providerHostAutoRollover"),
  strictBoolean("liveWorktreeMonitoringEnabled"),
  strictBoolean("sourceReviewSubmissionsEnabled"),
  guardedField(
    "sourceReviewResponseTurns",
    isSourceReviewResponseTurns,
    `sourceReviewResponseTurns must be an integer from ${MIN_SOURCE_REVIEW_RESPONSE_TURNS} through ${MAX_SOURCE_REVIEW_RESPONSE_TURNS}`,
  ),
  strictBoolean("hostProcessObservabilityEnabled"),
  guardedField(
    "subagentMaxDepth",
    isSubagentMaxDepth,
    `subagentMaxDepth must be null or an integer from ${MIN_SUBAGENT_MAX_DEPTH} through ${MAX_SUBAGENT_MAX_DEPTH}`,
  ),
  lenientBoolean("composeAnchorsEnabled"),
  lenientBoolean("combineSteeredMessages"),
  guardedField(
    "turnTimestamps",
    oneOf("off", "before", "after"),
    "turnTimestamps must be one of: off, before, after",
  ),
  parsedField(
    "composerSteerTakes",
    resettable(oneOf(...COMPOSER_STEER_TAKES)),
    `composerSteerTakes must be one of: ${COMPOSER_STEER_TAKES.join(", ")}, or null`,
  ),
  guardedField(
    "hostAwakeMode",
    isHostAwakeMode,
    "hostAwakeMode must be one of: off, idle, idle-and-closed-lid-on-external-power",
  ),
  guardedField(
    "hostAwakeBatteryFloorPercent",
    isHostAwakeBatteryFloorPercent,
    "hostAwakeBatteryFloorPercent must be a whole number from 1 through 100",
  ),
  parsedField(
    "deferredJoinWindowSeconds",
    resettable(isNonNegativeNumber),
    "deferredJoinWindowSeconds must be a non-negative number of seconds (0 = never join)",
  ),
  readProjectQueueReadinessCheck,
  parsedField(
    "projectQueueQuietSeconds",
    secondsInRange({
      min: 0,
      max: MAX_PROJECT_QUEUE_QUIET_SECONDS,
      clamp: clampProjectQueueQuietSeconds,
      defaultSeconds: DEFAULT_PROJECT_QUEUE_QUIET_SECONDS,
    }),
    `projectQueueQuietSeconds must be a number of seconds from 0 to ${MAX_PROJECT_QUEUE_QUIET_SECONDS}`,
  ),
  parsedField(
    "clearloopInactivitySeconds",
    secondsInRange({
      min: MIN_CLEARLOOP_INACTIVITY_SECONDS,
      max: MAX_CLEARLOOP_INACTIVITY_SECONDS,
      clamp: clampClearloopInactivitySeconds,
      defaultSeconds: DEFAULT_CLEARLOOP_INACTIVITY_SECONDS,
    }),
    `clearloopInactivitySeconds must be a number of seconds from ${MIN_CLEARLOOP_INACTIVITY_SECONDS} to ${MAX_CLEARLOOP_INACTIVITY_SECONDS}`,
  ),
  readYaClientBaseUrl,
  parsedField(
    "hostIdentity",
    parseHostIdentity,
    "hostIdentity.icon must contain exactly one marker",
  ),
  readChromeOsHosts,
  readAllowedHosts,
  parsedField("fileAccess", parseFileAccess, "Invalid fileAccess setting"),
  readLimitedUserInstructions,
  clearableText("globalInstructions", 10000),
  readAgentContextHints,
  strictBoolean("wakeTurnsEnabled"),
  parsedField(
    "claudeGatewayUrl",
    (raw) => (isBlank(raw) ? undefined : normalizeClaudeGatewayUrl(raw)),
    "claudeGatewayUrl must be an http(s) URL without credentials, query parameters, or a fragment",
  ),
  parsedField(
    "claudeGatewayStartCommand",
    parseClaudeGatewayStartCommand,
    "claudeGatewayStartCommand must be a shell command of at most 10000 characters without NUL bytes",
  ),
  readGatewayServices,
  parsedField(
    "defaultGatewayServiceId",
    parseDefaultGatewayServiceId,
    "defaultGatewayServiceId must be a service id",
  ),
  strictBoolean("gatewayServiceExportEnabled"),
  strictBoolean("gatewayServiceEffortDetection"),
  strictBoolean("claudeGatewayDisableAgent"),
  strictBoolean("claudeGatewayDisablePlanMode"),
  clearableText("ollamaUrl"),
  clearableText("ollamaSystemPrompt", 10000),
  lenientBoolean("ollamaUseFullSystemPrompt"),
  lenientBoolean("grokBuildUseXaiApiKey"),
  parsedField(
    "claudeAdditionalModels",
    parseClaudeAdditionalModelSelections,
    "Invalid claudeAdditionalModels setting",
  ),
  parsedField(
    "claudeAutoCompactPercentOverride",
    parseClaudeAutoCompactPercentOverride,
    "claudeAutoCompactPercentOverride must be an integer from 1 to 100, or 0/null to clear",
  ),
  parsedField(
    "claudeSteerBackgroundBash",
    parseClaudeSteerBackgroundBashSettings,
    "claudeSteerBackgroundBash must contain valid allowRegex and denyRegex strings",
  ),
  lenientBoolean("deviceBridgeEnabled"),
  parsedField(
    "newSessionDefaults",
    parseNewSessionDefaults,
    "Invalid newSessionDefaults setting",
  ),
  readClientDefaults,
  parsedField(
    "launchModelNames",
    parseLaunchModelNames,
    "Invalid launchModelNames setting",
  ),
  parsedField(
    "projectBoss",
    parseProjectBossSettings,
    "Invalid projectBoss setting",
  ),
  parsedField(
    "speechAudioRetention",
    parseSpeechAudioRetention,
    "Invalid speechAudioRetention setting",
  ),
  parsedField(
    "speechVoiceBackends",
    parseSpeechVoiceBackends,
    "speechVoiceBackends must be an array of local STT backend ids (ya-whisper, ya-parakeet, ya-nemo, ya-granite, ya-qwen)",
  ),
  parsedField(
    "instructionRestoration",
    parseInstructionRestorationSettings,
    "instructionRestoration requires known providers, an absolute prefix, a relative .md glob, and delayTurns from 0 to 10",
  ),
  parsedField(
    "longContextEffortWarning",
    parseLongContextEffortWarningSettings,
    "longContextEffortWarning must use known provider checkboxes and a non-negative integer thresholdTokens",
  ),
  parsedField(
    "promptCacheKeepalive",
    parsePromptCacheKeepalive,
    `promptCacheKeepalive must configure provider modes (${PROMPT_CACHE_KEEPALIVE_MODES.join(
      ", ",
    )}) and integer inactivityMinutes between 1 and 1440 (default ${DEFAULT_PROMPT_CACHE_KEEPALIVE_INACTIVITY_MINUTES})`,
  ),
  parsedField(
    "cacheMissBilling",
    parseCacheMissBilling,
    "cacheMissBilling must use booleans for enabled/showToasts, freshWindowMinutes and providerFreshWindowMinutes 1-1440, recentActivityMinutes and ignoreAfterMinutes 0-1440, and minimumWastedTokens 1-5000000",
  ),
  lenientBoolean("lifecycleWebhooksEnabled"),
  lenientBoolean("lifecycleWebhookDryRun"),
  clearableText("lifecycleWebhookUrl", 2000),
  clearableText("lifecycleWebhookToken", 5000),
  guardedField(
    "codexReasoningSummary",
    isCodexReasoningSummary,
    `codexReasoningSummary must be one of: ${CODEX_REASONING_SUMMARIES.join(", ")}`,
  ),
  parsedField(
    "codexPlanToolMode",
    resettable(isCodexPlanToolMode),
    `codexPlanToolMode must be one of: ${CODEX_PLAN_TOOL_MODES.join(", ")}, or null`,
  ),
  parsedField(
    "steeringModes",
    parseSteeringModeSettings,
    "steeringModes must map codex to gentle or immediate",
  ),
  parsedField(
    "codexCyberAccessProgram",
    resettable(isCodexCyberAccessProgram),
    `codexCyberAccessProgram must be one of: ${CODEX_CYBER_ACCESS_PROGRAMS.join(", ")}, or null`,
  ),
  parsedField(
    "codexUpdatePolicy",
    resettable<CodexUpdatePolicy>(
      oneOf(...CODEX_UPDATE_POLICIES),
      DEFAULT_SERVER_SETTINGS.codexUpdatePolicy,
    ),
    "codexUpdatePolicy must be one of: auto, notify, off",
  ),
  parsedField(
    "codexRequiredUpdateDismissed",
    resettable(isCodexVersion),
    "codexRequiredUpdateDismissed must be a version or null",
  ),
  strictBoolean("codexReloadSafeSessions"),
  strictBoolean("mcpAppViews"),
  strictBoolean("idleReapAtCacheExpiry"),
  parsedField(
    "idleReapHours",
    (raw) => (isIdleReapHours(raw) ? normalizeIdleReapHours(raw) : null),
    "idleReapHours must be a finite number no greater than 72",
  ),
];

/** The settings an update body names, or the response that refuses it. */
export function readSettingsUpdate(
  c: Context,
  body: SettingsUpdates,
  saved: Pick<ServerSettingsService, "getSetting">,
): { updates: SettingsUpdates } | { refusal: Response } {
  const request: SettingsUpdateRequest = { c, body, saved, updates: {} };
  for (const readField of SETTINGS_FIELD_READERS) {
    const refusal = readField(request);
    if (refusal) return { refusal };
  }
  if (Object.keys(request.updates).length === 0)
    return {
      refusal: invalid(request, "At least one valid setting is required"),
    };
  return { updates: request.updates };
}
