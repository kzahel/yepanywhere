import { isRouterId } from "../services/router-launch-selection.js";
import {
  ALL_PERMISSION_MODES,
  ALL_PROVIDERS,
  type AgentContextHints,
  type BusyComposerDefaultAction,
  type CacheMissBillingSettings,
  type ClientDefaults,
  type CollapsedComposerButtonPreference,
  type EffortLevel,
  type GrokSpeechAudioClientDefault,
  type HostIdentity,
  type LaunchModelNames,
  type NewSessionDefaults,
  DEFAULT_CACHE_MISS_BILLING_SETTINGS,
  DEFAULT_PROJECT_BOSS_ASK_MINUTES,
  DEFAULT_PROJECT_BOSS_DONE_MINUTES,
  DEFAULT_PROJECT_BOSS_MESSAGE_PREFIX,
  DEFAULT_PROJECT_BOSS_NEWS_MINUTES,
  DEFAULT_PROJECT_BOSS_PROMPTS,
  DEFAULT_PROJECT_BOSS_SETTINGS,
  MAX_PROJECT_BOSS_MESSAGE_PREFIX_LENGTH,
  MAX_PROJECT_BOSS_PRESETS,
  MAX_PROJECT_BOSS_PROMPT_LENGTH,
  MAX_PROJECT_BOSS_WAIT_MINUTES,
  PROJECT_BOSS_PROMPT_KEYS,
  type ProjectBossPreset,
  type ProjectBossSettings,
  PROMPT_CACHE_KEEPALIVE_MODES,
  PROMPT_SUGGESTION_MODES,
  type PromptCacheKeepaliveMode,
  type PromptCacheKeepaliveSettings,
  type ProviderName,
  type ProviderSessionDefaults,
  RECAP_MODES,
  clampRecapAfterSeconds,
  type SessionSandboxLevel,
  type SessionToolbarPresenceClientDefaults,
  type SpeechSmartTurnClientDefault,
  type ThinkingMode,
  type ToolbarControlPresence,
  canonicalThinkingOption,
  isThinkingOption,
  normalizeHostIdentityIcon,
  asRecord,
} from "@yep-anywhere/shared";
import {
  type FileAccessSettings,
  normalizeFileAccess,
} from "../middleware/file-access.js";
import type { SpeechAudioRetentionSettings } from "../services/server-settings.js";
import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SPEECH_AUDIO_RETENTION_MAX_AGE_DAYS,
  DEFAULT_SPEECH_AUDIO_RETENTION_MAX_BYTES,
  MAX_CLAUDE_GATEWAY_START_COMMAND_LENGTH,
} from "../services/ServerSettingsService.js";
import {
  isValidSshHostAlias,
  normalizeSshHostAlias,
} from "../utils/sshHostAlias.js";
const SESSION_TOOLBAR_PRESENCE_CLIENT_DEFAULT_KEYS = [
  "modeSelector",
  "steerNow",
  "attachments",
  "slashMenu",
  "thinkingToggle",
  "renderMode",
  "microphone",
  "waveform",
  "shortcutsHelp",
  "contextUsage",
  "btw",
  "nudge",
  "sessionStatus",
  "projectQueue",
  "projectQueueNewSessionShortcut",
  "syntheticDone",
  "topicShift",
  "composerRecall",
] as const satisfies readonly (keyof SessionToolbarPresenceClientDefaults)[];
const TOOLBAR_CONTROL_PRESENCES = [
  "off",
  "hidden",
  "pin",
  "last",
  "mid",
  "first",
] as const satisfies readonly ToolbarControlPresence[];
const CLIENT_DEFAULT_KEYS = [
  "speech",
  "bangCommandsEnabled",
  "busyComposerDefaultAction",
  "collapsedComposerButton",
  "sessionToolbarPresence",
  "steerNowDefault",
  "steerNowDefaultByProvider",
  "patientQueueDefault",
  "patientQueueCompactAtPercent",
  "topicShiftCompactAtPercent",
  "projectQueueCtrlEnterEnabled",
  "compactAtContextPercent",
  "forceYaOrchestratedCompaction",
] as const;
const BUSY_COMPOSER_DEFAULT_ACTIONS = [
  "steer",
  "queue",
] as const satisfies readonly BusyComposerDefaultAction[];
const COLLAPSED_COMPOSER_BUTTON_PREFERENCES = [
  "primary",
  "alternate",
  "microphone",
] as const satisfies readonly CollapsedComposerButtonPreference[];
const SPEECH_CLIENT_DEFAULT_KEYS = [
  "voiceInputEnabled",
  "speechMethod",
  "speechSmartTurnSettings",
  "grokSpeechAudioSettings",
] as const;
const THINKING_MODES = [
  "off",
  "auto",
  "on",
] as const satisfies readonly ThinkingMode[];
const EFFORT_LEVELS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly EffortLevel[];
const SANDBOX_LEVELS = [
  "none",
  "project-write",
] as const satisfies readonly SessionSandboxLevel[];
const MAX_SPEECH_SMART_TURN_TIMEOUT_MS = 10000;
const MAX_SPEECH_SMART_TURN_GRACE_MS = 1500;

export function parseHostAliasList(rawHosts: unknown[]): {
  hosts: string[];
  invalidHost?: string;
} {
  const hosts: string[] = [];

  for (const rawHost of rawHosts) {
    if (typeof rawHost !== "string") continue;

    const host = normalizeSshHostAlias(rawHost);
    if (!host) continue;
    if (!isValidSshHostAlias(host)) {
      return { hosts: [], invalidHost: host };
    }

    hosts.push(host);
  }

  return { hosts };
}

export function normalizeClaudeGatewayUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2000) return null;

  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password || url.search || url.hash) return null;

    const normalized = url.toString();
    return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
  } catch {
    return null;
  }
}

export function parseClaudeGatewayStartCommand(
  raw: unknown,
): string | undefined | null {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.length > MAX_CLAUDE_GATEWAY_START_COMMAND_LENGTH ||
    trimmed.includes("\0")
  ) {
    return null;
  }
  return trimmed;
}

export function parseClaudeAutoCompactPercentOverride(
  raw: unknown,
): number | undefined | null {
  if (raw === undefined || raw === null || raw === "" || raw === 0) {
    return undefined;
  }
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > 100
  ) {
    return null;
  }
  return raw;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseOptionalString(
  value: unknown,
  maxLength: number,
): string | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return null;
  return value.length > 0 ? value.slice(0, maxLength) : undefined;
}

/** Like the clearable parsers, for a field that a form may also send empty. */
function parseOptionalChoice<T extends string>(
  value: unknown,
  choices: readonly T[],
): T | undefined | null {
  return value === "" ? undefined : parseClearableChoice(value, choices);
}

function parseOptionalRecapAfterSeconds(
  value: unknown,
): number | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "number" && Number.isFinite(value)
    ? clampRecapAfterSeconds(value)
    : null;
}

/**
 * Stores what a parser returned and reports whether it was valid. Null is
 * invalid; undefined is valid and stores nothing.
 */
function assignParsed<T, K extends keyof T>(
  target: T,
  key: K,
  value: T[K] | undefined | null,
): boolean {
  if (value === null) return false;
  if (value !== undefined) target[key] = value;
  return true;
}

/** Router choices apply only with a pool; without one they are dropped. */
function assignRouterDefaults(
  parsed: ProviderSessionDefaults,
  raw: Record<string, unknown>,
): boolean {
  for (const key of [
    "routerPoolId",
    "routerAccountId",
    "routerPolicy",
  ] as const) {
    const value = parseOptionalString(
      raw[key],
      key === "routerPolicy" ? 64 : 200,
    );
    if (!assignParsed(parsed, key, value)) return false;
  }
  const connectors = parseClearableBoolean(raw.routerClaudeAiConnectors);
  if (connectors === null) return false;
  if (connectors) parsed.routerClaudeAiConnectors = true;
  if (!parsed.routerPoolId) {
    delete parsed.routerId;
    delete parsed.routerAccountId;
    delete parsed.routerPolicy;
    delete parsed.routerClaudeAiConnectors;
  }
  return true;
}

function parseProviderSessionDefaults(
  raw: unknown,
): ProviderSessionDefaults | undefined | null {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (!isRecord(raw)) return null;

  const parsed: ProviderSessionDefaults = {};
  if (raw.routerId !== undefined) {
    if (!isRouterId(raw.routerId)) return null;
    parsed.routerId = raw.routerId;
  }
  const valid =
    assignParsed(parsed, "model", parseOptionalString(raw.model, 200)) &&
    assignParsed(
      parsed,
      "serviceTier",
      parseOptionalString(raw.serviceTier, 64),
    ) &&
    assignRouterDefaults(parsed, raw) &&
    assignParsed(
      parsed,
      "thinkingMode",
      parseOptionalChoice(raw.thinkingMode, THINKING_MODES),
    ) &&
    assignParsed(
      parsed,
      "effortLevel",
      parseOptionalChoice(raw.effortLevel, EFFORT_LEVELS),
    ) &&
    assignParsed(
      parsed,
      "helperSideModel",
      parseOptionalString(raw.helperSideModel, 200),
    );
  if (!valid) return null;

  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

const MAX_FILE_ACCESS_CUSTOM_ENTRIES = 100;
const MAX_FILE_ACCESS_CUSTOM_LENGTH = 1024;

/**
 * Returns:
 * - `null` when the payload is invalid
 * - `undefined` when the setting should be cleared (reset to secure defaults)
 * - a normalized object when valid
 */
export function parseFileAccess(
  raw: unknown,
): FileAccessSettings | undefined | null {
  if (raw === undefined) return null;
  if (raw === null || raw === "") return undefined;
  if (!isRecord(raw)) return null;

  const allowedKeys = new Set([
    "projects",
    "uploads",
    "temp",
    "home",
    "custom",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) return null;
  }
  for (const key of ["projects", "uploads", "temp", "home"] as const) {
    if (key in raw && typeof raw[key] !== "boolean") return null;
  }
  if ("custom" in raw) {
    if (
      !Array.isArray(raw.custom) ||
      raw.custom.length > MAX_FILE_ACCESS_CUSTOM_ENTRIES
    ) {
      return null;
    }
    for (const entry of raw.custom) {
      if (
        typeof entry !== "string" ||
        entry.length > MAX_FILE_ACCESS_CUSTOM_LENGTH
      ) {
        return null;
      }
    }
  }

  return normalizeFileAccess({
    projects: raw.projects as boolean | undefined,
    uploads: raw.uploads as boolean | undefined,
    temp: raw.temp as boolean | undefined,
    home: raw.home as boolean | undefined,
    custom: (raw.custom as string[] | undefined) ?? [],
  });
}

export function parseAgentContextHints(
  raw: unknown,
  current: AgentContextHints | undefined,
): AgentContextHints | null {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) return null;

  const parsed: AgentContextHints = { ...current };
  if ("latexMathRendering" in raw) {
    if (typeof raw.latexMathRendering !== "boolean") return null;
    parsed.latexMathRendering = raw.latexMathRendering;
  }

  return parsed;
}

export function parseHostIdentity(
  raw: unknown,
): HostIdentity | undefined | null {
  if (raw === null || raw === "") return undefined;
  if (!isRecord(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (key !== "icon") return null;
  }
  if (raw.icon === undefined || raw.icon === null || raw.icon === "") {
    return undefined;
  }
  const icon = normalizeHostIdentityIcon(raw.icon);
  return icon ? { icon } : null;
}

/**
 * Returns:
 * - `null` when the payload is invalid
 * - `undefined` when the setting should be cleared
 * - an object when valid defaults should be saved
 */
function parseProjectBossPresets(raw: unknown): ProjectBossPreset[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_PROJECT_BOSS_PRESETS) return null;
  const presets = new Map<string, ProjectBossPreset>();
  for (const value of raw) {
    const input = asRecord(value);
    const provider = input?.provider as ProviderName;
    const model = parseOptionalString(input?.model, 256);
    const thinking = input?.thinking ?? undefined;
    if (
      !ALL_PROVIDERS.includes(provider) ||
      model === null ||
      (thinking !== undefined && !isThinkingOption(thinking))
    )
      return null;
    const preset = {
      provider,
      ...(model ? { model } : {}),
      ...(thinking ? { thinking: canonicalThinkingOption(thinking) } : {}),
    };
    presets.set(JSON.stringify(preset), preset);
  }
  return [...presets.values()];
}

/** Undefined clears the setting; null means the value is invalid. */
/**
 * A write names only what it changes, so saves of different choices that
 * overlap keep each other's; null clears one. A null write restores the
 * defaults; a null result means the value is invalid.
 */
export function parseProjectBossSettings(
  raw: unknown,
  current?: ProjectBossSettings,
): ProjectBossSettings | null {
  if (raw === null) return DEFAULT_PROJECT_BOSS_SETTINGS;
  const changes = asRecord(raw);
  if (!changes) return null;
  const input: Record<string, unknown> = {
    ...DEFAULT_PROJECT_BOSS_SETTINGS,
    ...current,
    ...changes,
  };
  if (typeof input.enabled !== "boolean") return null;
  const parsed: ProjectBossSettings = { enabled: input.enabled };

  const prompts = asRecord(input.prompts ?? {});
  if (!prompts) return null;
  for (const key of PROJECT_BOSS_PROMPT_KEYS) {
    const prompt = prompts[key];
    if (prompt === undefined || prompt === null) continue;
    if (
      typeof prompt !== "string" ||
      prompt.length > MAX_PROJECT_BOSS_PROMPT_LENGTH
    )
      return null;
    if (prompt.trim() && prompt !== DEFAULT_PROJECT_BOSS_PROMPTS[key])
      parsed.prompts = { ...parsed.prompts, [key]: prompt };
  }

  const addition = input.promptAddition ?? "";
  if (
    typeof addition !== "string" ||
    addition.length > MAX_PROJECT_BOSS_PROMPT_LENGTH
  )
    return null;
  if (addition.trim()) parsed.promptAddition = addition;

  for (const key of ["launch", "workers"] as const) {
    if (input[key] === undefined || input[key] === null) continue;
    const choices = parseNewSessionDefaults(input[key]);
    if (choices === null) return null;
    if (choices) parsed[key] = choices;
  }

  const presets = parseProjectBossPresets(input.presets ?? []);
  if (!presets) return null;
  if (presets.length) parsed.presets = presets;

  const prefix = input.messagePrefix ?? DEFAULT_PROJECT_BOSS_MESSAGE_PREFIX;
  if (
    typeof prefix !== "string" ||
    prefix.length > MAX_PROJECT_BOSS_MESSAGE_PREFIX_LENGTH
  )
    return null;
  // One line, because it is quoted inside the boss's instructions.
  const messagePrefix = prefix.replace(/\s+/g, " ").trim();
  if (messagePrefix !== DEFAULT_PROJECT_BOSS_MESSAGE_PREFIX)
    parsed.messagePrefix = messagePrefix;

  for (const [key, usual] of [
    ["askAfterMinutes", DEFAULT_PROJECT_BOSS_ASK_MINUTES],
    ["doneAfterMinutes", DEFAULT_PROJECT_BOSS_DONE_MINUTES],
    ["newsAfterMinutes", DEFAULT_PROJECT_BOSS_NEWS_MINUTES],
  ] as const) {
    const minutes = input[key];
    // Null is a choice here: never.
    if (minutes === undefined || minutes === usual) continue;
    if (
      minutes !== null &&
      (!Number.isInteger(minutes) ||
        (minutes as number) < 0 ||
        (minutes as number) > MAX_PROJECT_BOSS_WAIT_MINUTES)
    )
      return null;
    parsed[key] = minutes as number | null;
  }
  return parsed;
}

const MAX_LAUNCH_MODEL_NAMES = 100;

/** Undefined clears the setting; null means the value is invalid. */
export function parseLaunchModelNames(
  raw: unknown,
): LaunchModelNames | undefined | null {
  if (raw === null) return undefined;
  const input = asRecord(raw);
  if (!input) return null;
  const entries = Object.entries(input);
  if (entries.length > MAX_LAUNCH_MODEL_NAMES) return null;
  const parsed: LaunchModelNames = {};
  for (const [name, value] of entries) {
    const target = asRecord(value);
    const model = parseOptionalString(target?.model, 256);
    if (
      !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) ||
      !ALL_PROVIDERS.includes(target?.provider as ProviderName) ||
      model === null
    )
      return null;
    parsed[name] = {
      provider: target?.provider as ProviderName,
      ...(model ? { model } : {}),
    };
  }
  return entries.length ? parsed : undefined;
}

/** A firewall choice is kept only for the sandbox it belongs to. */
function assignSandboxDefaults(
  parsed: NewSessionDefaults,
  input: Record<string, unknown>,
): boolean {
  if (
    !assignParsed(
      parsed,
      "sandboxLevel",
      parseOptionalChoice(input.sandboxLevel, SANDBOX_LEVELS),
    )
  )
    return false;
  const firewall = parseClearableBoolean(input.sandboxNetworkFirewall);
  if (parsed.sandboxLevel === "project-write")
    return assignParsed(parsed, "sandboxNetworkFirewall", firewall);
  return firewall !== null && firewall !== true;
}

function parseDefaultsByProvider(
  raw: unknown,
): NewSessionDefaults["providers"] | null {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (!isRecord(raw)) return null;
  const providers: NonNullable<NewSessionDefaults["providers"]> = {};
  for (const [providerName, rawDefaults] of Object.entries(raw)) {
    if (
      !ALL_PROVIDERS.includes(providerName as ProviderName) ||
      !assignParsed(
        providers,
        providerName as ProviderName,
        parseProviderSessionDefaults(rawDefaults),
      )
    )
      return null;
  }
  return Object.keys(providers).length > 0 ? providers : undefined;
}

export function parseNewSessionDefaults(
  raw: unknown,
): NewSessionDefaults | undefined | null {
  if (raw === undefined) return null;
  if (raw === null || raw === "") return undefined;
  if (!isRecord(raw)) return null;

  const parsed: NewSessionDefaults = {};
  const valid =
    assignParsed(
      parsed,
      "provider",
      parseOptionalChoice(raw.provider, ALL_PROVIDERS),
    ) &&
    assignParsed(parsed, "model", parseOptionalString(raw.model, 200)) &&
    assignParsed(
      parsed,
      "serviceTier",
      parseOptionalString(raw.serviceTier, 64),
    ) &&
    assignParsed(
      parsed,
      "permissionMode",
      parseOptionalChoice(raw.permissionMode, ALL_PERMISSION_MODES),
    ) &&
    assignSandboxDefaults(parsed, raw) &&
    assignParsed(
      parsed,
      "recapMode",
      parseOptionalChoice(raw.recapMode, RECAP_MODES),
    ) &&
    assignParsed(
      parsed,
      "recapAfterSeconds",
      parseOptionalRecapAfterSeconds(raw.recapAfterSeconds),
    ) &&
    assignParsed(
      parsed,
      "promptSuggestionMode",
      parseOptionalChoice(raw.promptSuggestionMode, PROMPT_SUGGESTION_MODES),
    ) &&
    assignParsed(parsed, "providers", parseDefaultsByProvider(raw.providers));
  if (!valid) return null;

  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function parseSpeechSmartTurnClientDefault(
  raw: unknown,
): SpeechSmartTurnClientDefault | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.enabled !== "boolean" ||
    typeof raw.threshold !== "number" ||
    typeof raw.timeoutMs !== "number" ||
    !Number.isFinite(raw.threshold) ||
    !Number.isFinite(raw.timeoutMs) ||
    raw.threshold < 0 ||
    raw.threshold > 1 ||
    raw.timeoutMs < 0 ||
    raw.timeoutMs > MAX_SPEECH_SMART_TURN_TIMEOUT_MS
  ) {
    return null;
  }
  const parsed: SpeechSmartTurnClientDefault = {
    enabled: raw.enabled,
    threshold: raw.threshold,
    timeoutMs: Math.round(raw.timeoutMs),
  };
  // Optional so pre-grace clients' payloads still parse; absent means the
  // client-side default (0).
  if (raw.graceMs !== undefined) {
    if (
      typeof raw.graceMs !== "number" ||
      !Number.isFinite(raw.graceMs) ||
      raw.graceMs < 0 ||
      raw.graceMs > MAX_SPEECH_SMART_TURN_GRACE_MS
    ) {
      return null;
    }
    parsed.graceMs = Math.round(raw.graceMs);
  }
  return parsed;
}

function parseGrokSpeechAudioClientDefault(
  raw: unknown,
): GrokSpeechAudioClientDefault | null {
  if (!isRecord(raw)) return null;
  if (raw.uplinkMode !== "pcm16" && raw.uplinkMode !== "browser-compressed") {
    return null;
  }
  return { uplinkMode: raw.uplinkMode };
}

function parseSessionToolbarPresenceClientDefaults(
  raw: unknown,
): SessionToolbarPresenceClientDefaults | undefined | null {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (!isRecord(raw)) return null;

  const allowedKeys = new Set<string>(
    SESSION_TOOLBAR_PRESENCE_CLIENT_DEFAULT_KEYS,
  );
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) return null;
  }
  const allowedPresences = new Set<string>(TOOLBAR_CONTROL_PRESENCES);

  const parsed: SessionToolbarPresenceClientDefaults = {};
  for (const key of SESSION_TOOLBAR_PRESENCE_CLIENT_DEFAULT_KEYS) {
    if (!(key in raw)) continue;
    const value = raw[key];
    if (typeof value !== "string" || !allowedPresences.has(value)) return null;
    parsed[key] = value as ToolbarControlPresence;
  }
  return Object.keys(parsed).length > 0 ? parsed : null;
}

// Per-model compaction thresholds: each value is "compact at X% of that
// model's context window". Reject non-numbers (the slider only ever sends
// numbers), but treat out-of-range like the load path does — keep 1–99 and
// drop anything else (including >= 100 = "off"). An empty result clears the
// setting. The returned map is authoritative: the client always sends the
// full map, so mergeClientDefaults replaces rather than per-model merges,
// which is what makes turning a model "off" (dropping its key) take effect.
function parseCompactAtContextPercent(
  raw: unknown,
): Record<string, number> | undefined | null {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (!isRecord(raw)) return null;
  const cleaned: Record<string, number> = {};
  for (const [modelId, value] of Object.entries(raw)) {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    const pct = Math.round(value);
    if (pct > 0 && pct < 100) cleaned[modelId] = pct;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/**
 * Per-provider Steer now overrides, replaced as a whole: an absent provider
 * inherits the global default, and `null` or `{}` clears every override.
 */
function parseSteerNowDefaultByProvider(
  raw: unknown,
): Partial<Record<ProviderName, boolean>> | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) return null;
  const parsed: Partial<Record<ProviderName, boolean>> = {};
  for (const [provider, value] of Object.entries(raw)) {
    if (
      !ALL_PROVIDERS.includes(provider as ProviderName) ||
      typeof value !== "boolean"
    )
      return null;
    parsed[provider as ProviderName] = value;
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

/** Returns null for an invalid value and undefined for one that clears. */
function parseSpeechClientDefaults(
  raw: unknown,
): ClientDefaults["speech"] | null {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (!isRecord(raw)) return null;

  const allowedKeys = new Set<string>(SPEECH_CLIENT_DEFAULT_KEYS);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) return null;
  }

  const speech: NonNullable<ClientDefaults["speech"]> = {};
  if ("voiceInputEnabled" in raw) {
    if (typeof raw.voiceInputEnabled !== "boolean") return null;
    speech.voiceInputEnabled = raw.voiceInputEnabled;
  }
  if ("speechMethod" in raw) {
    if (
      typeof raw.speechMethod !== "string" ||
      raw.speechMethod.trim().length === 0
    ) {
      return null;
    }
    speech.speechMethod = raw.speechMethod.trim().slice(0, 120);
  }
  if ("speechSmartTurnSettings" in raw) {
    const parsedSmartTurn = parseSpeechSmartTurnClientDefault(
      raw.speechSmartTurnSettings,
    );
    if (!parsedSmartTurn) return null;
    speech.speechSmartTurnSettings = parsedSmartTurn;
  }
  if ("grokSpeechAudioSettings" in raw) {
    const parsedGrokAudio = parseGrokSpeechAudioClientDefault(
      raw.grokSpeechAudioSettings,
    );
    if (!parsedGrokAudio) return null;
    speech.grokSpeechAudioSettings = parsedGrokAudio;
  }
  return Object.keys(speech).length > 0 ? speech : null;
}

function parseClearableBoolean(raw: unknown): boolean | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  return typeof raw === "boolean" ? raw : null;
}

function parseClearableInteger(
  raw: unknown,
  min: number,
  max: number,
): number | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  return typeof raw === "number" &&
    Number.isInteger(raw) &&
    raw >= min &&
    raw <= max
    ? raw
    : null;
}

function parseClearablePercent(raw: unknown): number | undefined | null {
  return parseClearableInteger(raw, 1, 100);
}

function parseClearableChoice<T extends string>(
  raw: unknown,
  choices: readonly T[],
): T | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  return choices.includes(raw as T) ? (raw as T) : null;
}

/**
 * Each parser returns null for an invalid value and undefined for one that
 * clears the default.
 */
const CLIENT_DEFAULT_PARSERS: {
  readonly [K in (typeof CLIENT_DEFAULT_KEYS)[number]]: (
    raw: unknown,
  ) => ClientDefaults[K] | null;
} = {
  speech: parseSpeechClientDefaults,
  bangCommandsEnabled: parseClearableBoolean,
  busyComposerDefaultAction: (raw) =>
    parseClearableChoice(raw, BUSY_COMPOSER_DEFAULT_ACTIONS),
  collapsedComposerButton: (raw) =>
    parseClearableChoice(raw, COLLAPSED_COMPOSER_BUTTON_PREFERENCES),
  sessionToolbarPresence: parseSessionToolbarPresenceClientDefaults,
  steerNowDefault: parseClearableBoolean,
  steerNowDefaultByProvider: parseSteerNowDefaultByProvider,
  patientQueueDefault: parseClearableBoolean,
  patientQueueCompactAtPercent: parseClearablePercent,
  topicShiftCompactAtPercent: parseClearablePercent,
  projectQueueCtrlEnterEnabled: parseClearableBoolean,
  compactAtContextPercent: parseCompactAtContextPercent,
  forceYaOrchestratedCompaction: parseClearableBoolean,
};

function assignClientDefault<K extends (typeof CLIENT_DEFAULT_KEYS)[number]>(
  parsed: ClientDefaults,
  key: K,
  raw: unknown,
): boolean {
  const value = CLIENT_DEFAULT_PARSERS[key](raw);
  if (value === null) return false;
  parsed[key] = value;
  return true;
}

export function parseClientDefaults(
  raw: unknown,
): ClientDefaults | undefined | null {
  if (raw === undefined) return null;
  if (raw === null || raw === "") return undefined;
  if (!isRecord(raw)) return null;

  const allowedKeys = new Set<string>(CLIENT_DEFAULT_KEYS);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) return null;
  }
  if (Object.keys(raw).length === 0) return null;

  const parsed: ClientDefaults = {};
  for (const key of CLIENT_DEFAULT_KEYS) {
    if (key in raw && !assignClientDefault(parsed, key, raw[key])) return null;
  }

  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

/** Replaces a default as a whole; undefined removes it. */
function replaceClientDefault<K extends keyof ClientDefaults>(
  merged: ClientDefaults,
  update: ClientDefaults,
  key: K,
): void {
  if (!(key in update)) return;
  if (update[key] === undefined) delete merged[key];
  else merged[key] = update[key];
}

export function mergeClientDefaults(
  current: ClientDefaults | undefined,
  update: ClientDefaults | undefined,
): ClientDefaults | undefined {
  if (!update) return undefined;
  const merged: ClientDefaults = { ...current };
  // In this order, which a newly added key keeps in the saved settings.
  for (const key of [
    "bangCommandsEnabled",
    "speech",
    "busyComposerDefaultAction",
    "collapsedComposerButton",
    "steerNowDefault",
    "steerNowDefaultByProvider",
    "patientQueueDefault",
    "patientQueueCompactAtPercent",
    "topicShiftCompactAtPercent",
    "projectQueueCtrlEnterEnabled",
    "sessionToolbarPresence",
    // The client always sends the complete map, so a model dropped from it
    // means "off" for that model.
    "compactAtContextPercent",
    "forceYaOrchestratedCompaction",
  ] as const)
    replaceClientDefault(merged, update, key);
  // An update of these two names only the choices it changes.
  if (update.speech) merged.speech = { ...current?.speech, ...update.speech };
  if (update.sessionToolbarPresence)
    merged.sessionToolbarPresence = {
      ...current?.sessionToolbarPresence,
      ...update.sessionToolbarPresence,
    };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function parseSpeechAudioRetention(
  raw: unknown,
): SpeechAudioRetentionSettings | null {
  if (raw === undefined || raw === null) {
    return DEFAULT_SERVER_SETTINGS.speechAudioRetention;
  }
  if (!isRecord(raw)) return null;

  const enabled =
    typeof raw.enabled === "boolean"
      ? raw.enabled
      : DEFAULT_SERVER_SETTINGS.speechAudioRetention.enabled;
  const maxAgeDays =
    raw.maxAgeDays === undefined || raw.maxAgeDays === null
      ? DEFAULT_SPEECH_AUDIO_RETENTION_MAX_AGE_DAYS
      : raw.maxAgeDays;
  const maxBytes =
    raw.maxBytes === undefined || raw.maxBytes === null
      ? DEFAULT_SPEECH_AUDIO_RETENTION_MAX_BYTES
      : raw.maxBytes;

  if (
    typeof maxAgeDays !== "number" ||
    !Number.isInteger(maxAgeDays) ||
    maxAgeDays < 1 ||
    maxAgeDays > 3650
  ) {
    return null;
  }
  if (
    typeof maxBytes !== "number" ||
    !Number.isInteger(maxBytes) ||
    maxBytes < 1024 * 1024 ||
    maxBytes > 100 * 1024 * 1024 * 1024
  ) {
    return null;
  }

  return { enabled, maxAgeDays, maxBytes };
}

export function parsePromptCacheKeepalive(
  raw: unknown,
): PromptCacheKeepaliveSettings | undefined | null {
  if (raw === undefined) return null;
  if (raw === null || raw === "") return undefined;
  if (!isRecord(raw)) return null;

  const rawProviders = raw.providers;
  if (rawProviders === undefined || rawProviders === null) return {};
  if (!isRecord(rawProviders)) return null;

  const providers: PromptCacheKeepaliveSettings["providers"] = {};
  for (const [providerName, rawProviderSetting] of Object.entries(
    rawProviders,
  )) {
    if (!ALL_PROVIDERS.includes(providerName as ProviderName)) return null;
    if (rawProviderSetting === undefined || rawProviderSetting === null) {
      continue;
    }
    if (!isRecord(rawProviderSetting)) return null;

    const setting: {
      mode?: PromptCacheKeepaliveMode;
      inactivityMinutes?: number;
    } = {};
    if ("mode" in rawProviderSetting) {
      if (
        typeof rawProviderSetting.mode !== "string" ||
        !PROMPT_CACHE_KEEPALIVE_MODES.includes(
          rawProviderSetting.mode as PromptCacheKeepaliveMode,
        )
      ) {
        return null;
      }
      setting.mode = rawProviderSetting.mode as PromptCacheKeepaliveMode;
    }
    if ("inactivityMinutes" in rawProviderSetting) {
      const value = rawProviderSetting.inactivityMinutes;
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 1 ||
        value > 1440
      ) {
        return null;
      }
      setting.inactivityMinutes = value;
    }
    if (Object.keys(setting).length > 0) {
      providers[providerName as ProviderName] = setting;
    }
  }

  return { providers };
}

function parseFreshWindowMinutesByProvider(
  raw: unknown,
): Partial<Record<ProviderName, number>> | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) return null;
  const parsed: Partial<Record<ProviderName, number>> = {};
  for (const [providerName, value] of Object.entries(raw)) {
    const minutes = parseClearableInteger(value, 1, 1440);
    if (
      !ALL_PROVIDERS.includes(providerName as ProviderName) ||
      minutes === undefined ||
      minutes === null
    )
      return null;
    parsed[providerName as ProviderName] = minutes;
  }
  return parsed;
}

/** An absent or null field takes its default. */
export function parseCacheMissBilling(
  raw: unknown,
): CacheMissBillingSettings | undefined | null {
  if (raw === undefined) return null;
  if (raw === null || raw === "") return DEFAULT_CACHE_MISS_BILLING_SETTINGS;
  if (!isRecord(raw)) return null;

  const parsed: CacheMissBillingSettings = {
    ...DEFAULT_CACHE_MISS_BILLING_SETTINGS,
  };
  const providerWindows = parseFreshWindowMinutesByProvider(
    raw.providerFreshWindowMinutes,
  );
  const valid =
    providerWindows !== null &&
    assignParsed(parsed, "enabled", parseClearableBoolean(raw.enabled)) &&
    assignParsed(parsed, "showToasts", parseClearableBoolean(raw.showToasts)) &&
    assignParsed(
      parsed,
      "freshWindowMinutes",
      parseClearableInteger(raw.freshWindowMinutes, 1, 1440),
    ) &&
    assignParsed(
      parsed,
      "minimumWastedTokens",
      parseClearableInteger(raw.minimumWastedTokens, 1, 5_000_000),
    ) &&
    assignParsed(
      parsed,
      "recentActivityMinutes",
      parseClearableInteger(raw.recentActivityMinutes, 0, 1440),
    ) &&
    assignParsed(
      parsed,
      "ignoreAfterMinutes",
      parseClearableInteger(raw.ignoreAfterMinutes, 0, 1440),
    );
  if (!valid) return null;

  parsed.providerFreshWindowMinutes = {
    ...DEFAULT_CACHE_MISS_BILLING_SETTINGS.providerFreshWindowMinutes,
    ...providerWindows,
  };
  return parsed;
}
