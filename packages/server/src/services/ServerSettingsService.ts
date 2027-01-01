/**
 * ServerSettingsService - Manages server-wide settings that persist across restarts
 *
 * Stores settings like:
 * - serviceWorkerEnabled: Whether clients should register the service worker
 */

import { randomUUID } from "node:crypto";
import {
  DEFAULT_INSTRUCTION_RESTORATION,
  DEFAULT_PROJECT_BOSS_SETTINGS,
  parseInstructionRestorationSettings,
  parseSteeringModeSettings,
} from "@yep-anywhere/shared";
import { normalizeMediaGallerySettings } from "@yep-anywhere/shared/media-gallery";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncDirectory } from "../utils/syncDirectory.js";
import type {
  ClientDefaults,
  SessionToolbarPresenceClientDefaults,
  ToolbarControlPresence,
} from "@yep-anywhere/shared";
import {
  DEFAULT_CACHE_MISS_BILLING_SETTINGS,
  defaultLimitedUserInstructions,
  limitedUserInstructionsError,
  upgradeUntouchedLimitedUserInstructions,
  DEFAULT_CLAUDE_STEER_BACKGROUND_BASH,
  DEFAULT_CODEX_REASONING_SUMMARY,
  DEFAULT_HOST_AWAKE_BATTERY_FLOOR_PERCENT,
  DEFAULT_CLEARLOOP_INACTIVITY_SECONDS,
  DEFAULT_PROJECT_QUEUE_QUIET_SECONDS,
  DEFAULT_SUBAGENT_MAX_DEPTH,
  clampClearloopInactivitySeconds,
  clampProjectQueueQuietSeconds,
  isIdleReapHours,
  isSubagentMaxDepth,
  normalizeIdleReapHours,
  normalizeYaClientBaseUrlFromShareViewerUrl,
  isHostAwakeBatteryFloorPercent,
  isHostAwakeMode,
  isCodexReasoningSummary,
  isCodexPlanToolMode,
  isCodexCyberAccessProgram,
  parseClaudeAdditionalModelSelections,
  parseClaudeSteerBackgroundBashSettings,
  parseGatewayServices,
  parseLongContextEffortWarningSettings,
  parseSpeechVoiceBackends,
  parseTimedAccessSettings,
  DEFAULT_LONG_CONTEXT_EFFORT_WARNING_SETTINGS,
} from "@yep-anywhere/shared";
import { reconcileGatewaySettings } from "./gatewayServiceSettings.js";
import type { ServerSettings } from "./server-settings.js";
import { publishDeferredDeliverySettings } from "../supervisor/deferredDeliverySettings.js";
import { parseRendezSettings } from "./rendez-settings.js";
import { withoutUnsupportedProviders } from "./unsupported-provider-settings.js";

const CURRENT_VERSION = 2;
export const DEFAULT_SPEECH_AUDIO_RETENTION_MAX_AGE_DAYS = 56;
export const DEFAULT_SPEECH_AUDIO_RETENTION_MAX_BYTES = 400 * 1024 * 1024;
const DEFAULT_SOURCE_REVIEW_RESPONSE_TURNS = 8;
export const MIN_SOURCE_REVIEW_RESPONSE_TURNS = 1;
export const MAX_SOURCE_REVIEW_RESPONSE_TURNS = 32;
export const MAX_CLAUDE_GATEWAY_START_COMMAND_LENGTH = 10_000;
const DEFAULT_CLIENT_DEFAULTS: ClientDefaults = {};

export const CODEX_UPDATE_POLICIES = ["auto", "notify", "off"] as const;
export type CodexUpdatePolicy = (typeof CODEX_UPDATE_POLICIES)[number];

/**
 * Live worktree monitoring defaults on only where its resource profile has
 * been measured. Linux uses the perf-validated bounded native watcher set.
 * macOS stays Off after the FSEvents watcher-exhaustion incident, and Windows
 * stays Off pending platform measurement. Explicit opt-in on either platform
 * runs poll-only with no native allocation. A stored choice always wins.
 */
export function defaultLiveWorktreeMonitoringEnabled(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "linux";
}

/** Default settings */
export const DEFAULT_SERVER_SETTINGS: ServerSettings = {
  projectDirectoryStorage: "app-data",
  toolResultMediaPreservation: "on-demand",
  serviceWorkerEnabled: true,
  persistRemoteSessionsToDisk: true,
  clientLogCollectionRequested: false,
  approvalAuditLogEnabled: false,
  agentServerAccessEnabled: false,
  agentApiEnabled: false,
  agentApiCommandGuideEnabled: true,
  agentApiManagementEnabled: false,
  agentApiSchedulingEnabled: true,
  agentSessionsWithoutMcp: true,
  publicSharesEnabled: false,
  limitedUsersEnabled: false,
  limitedUserInstructions: defaultLimitedUserInstructions(),
  providerHostAutoRollover: false,
  liveWorktreeMonitoringEnabled: defaultLiveWorktreeMonitoringEnabled(),
  projectBoss: DEFAULT_PROJECT_BOSS_SETTINGS,
  sourceReviewSubmissionsEnabled: true,
  sourceReviewResponseTurns: DEFAULT_SOURCE_REVIEW_RESPONSE_TURNS,
  hostProcessObservabilityEnabled: true,
  hostAwakeMode: "off",
  hostAwakeBatteryFloorPercent: DEFAULT_HOST_AWAKE_BATTERY_FLOOR_PERCENT,
  wakeTurnsEnabled: false,
  speechAudioRetention: {
    enabled: true,
    maxAgeDays: DEFAULT_SPEECH_AUDIO_RETENTION_MAX_AGE_DAYS,
    maxBytes: DEFAULT_SPEECH_AUDIO_RETENTION_MAX_BYTES,
  },
  speechVoiceBackends: [],
  lifecycleWebhooksEnabled: false,
  lifecycleWebhookDryRun: true,
  grokBuildUseXaiApiKey: false,
  claudeGatewayDisableAgent: true,
  claudeGatewayDisablePlanMode: true,
  subagentMaxDepth: DEFAULT_SUBAGENT_MAX_DEPTH,
  codexReasoningSummary: DEFAULT_CODEX_REASONING_SUMMARY,
  codexUpdatePolicy: "notify",
  codexReloadSafeSessions: false,
  mcpAppViews: false,
  idleReapAtCacheExpiry: false,
  claudeSteerBackgroundBash: DEFAULT_CLAUDE_STEER_BACKGROUND_BASH,
  clientDefaults: DEFAULT_CLIENT_DEFAULTS,
  cacheMissBilling: DEFAULT_CACHE_MISS_BILLING_SETTINGS,
  projectQueueQuietSeconds: DEFAULT_PROJECT_QUEUE_QUIET_SECONDS,
  clearloopInactivitySeconds: DEFAULT_CLEARLOOP_INACTIVITY_SECONDS,
  instructionRestoration: DEFAULT_INSTRUCTION_RESTORATION,
  longContextEffortWarning: DEFAULT_LONG_CONTEXT_EFFORT_WARNING_SETTINGS,
};

const TOOLBAR_PRESENCE_TIERS = new Set(["pin", "last", "mid", "first"]);

/**
 * Fold pre-presence toolbar defaults (a visibility boolean map plus a
 * narrowing-priority map) into the single presence map: explicit `false`
 * visibility becomes `hidden`, explicit `true` becomes the stored tier when
 * one exists (else stays absent, falling to client defaults). Values already
 * in `sessionToolbarPresence` win.
 */
function migrateLegacyToolbarClientDefaults(
  loaded: ClientDefaults | undefined,
): SessionToolbarPresenceClientDefaults {
  const legacy = loaded as
    | undefined
    | (ClientDefaults & {
        sessionToolbarVisibility?: Record<string, unknown>;
        sessionToolbarPriority?: Record<string, unknown>;
      });
  const presence: Record<string, ToolbarControlPresence> = {};
  const priority = legacy?.sessionToolbarPriority;
  if (priority) {
    for (const [key, value] of Object.entries(priority)) {
      if (typeof value === "string" && TOOLBAR_PRESENCE_TIERS.has(value)) {
        presence[key] = value as ToolbarControlPresence;
      }
    }
  }
  const visibility = legacy?.sessionToolbarVisibility;
  if (visibility) {
    for (const [key, value] of Object.entries(visibility)) {
      if (value === false) presence[key] = "hidden";
    }
  }
  return {
    ...presence,
    ...loaded?.sessionToolbarPresence,
  } as SessionToolbarPresenceClientDefaults;
}

function mergeLoadedClientDefaults(
  loaded: ClientDefaults | undefined,
): ClientDefaults | undefined {
  const merged: ClientDefaults = {
    ...DEFAULT_CLIENT_DEFAULTS,
    ...loaded,
  };
  delete (merged as Record<string, unknown>).sessionToolbarVisibility;
  delete (merged as Record<string, unknown>).sessionToolbarPriority;
  const speech = {
    ...DEFAULT_CLIENT_DEFAULTS.speech,
    ...loaded?.speech,
  };
  const sessionToolbarPresence = migrateLegacyToolbarClientDefaults(loaded);

  if (Object.keys(speech).length > 0) {
    merged.speech = speech;
  } else {
    delete merged.speech;
  }
  if (Object.keys(sessionToolbarPresence).length > 0) {
    merged.sessionToolbarPresence = sessionToolbarPresence;
  } else {
    delete merged.sessionToolbarPresence;
  }

  // Per-model compaction thresholds: keep only valid in-range percents (1–99);
  // anything else (including >= 100 = "off") is dropped per model, and an empty
  // map is removed so "off everywhere" stays canonically absent.
  const compactByModel = merged.compactAtContextPercent;
  if (compactByModel && typeof compactByModel === "object") {
    const cleaned: Record<string, number> = {};
    for (const [modelId, pct] of Object.entries(compactByModel)) {
      if (
        typeof pct === "number" &&
        Number.isFinite(pct) &&
        pct > 0 &&
        pct < 100
      ) {
        cleaned[modelId] = Math.round(pct);
      }
    }
    if (Object.keys(cleaned).length > 0) {
      merged.compactAtContextPercent = cleaned;
    } else {
      delete merged.compactAtContextPercent;
    }
  } else {
    delete merged.compactAtContextPercent;
  }
  if (typeof merged.forceYaOrchestratedCompaction !== "boolean") {
    delete merged.forceYaOrchestratedCompaction;
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** Keys older servers saved, left out of responses and future writes. */
interface RetiredServerSettings {
  heartbeatTurnsAfterMinutes?: unknown;
  heartbeatTurnText?: unknown;
  helperTargets?: unknown;
  postCompactReplay?: unknown;
}

function normalizeLoadedSettings(
  saved: ServerSettings & RetiredServerSettings,
): ServerSettings {
  const {
    heartbeatTurnsAfterMinutes: _heartbeatTurnsAfterMinutes,
    heartbeatTurnText: _heartbeatTurnText,
    helperTargets: _helperTargets,
    postCompactReplay: _postCompactReplay,
    ...current
  } = saved;
  const settings = withoutUnsupportedProviders(current);
  const normalized = { ...DEFAULT_SERVER_SETTINGS, ...settings };
  if (settings.rendez !== undefined) {
    normalized.rendez = parseRendezSettings(settings.rendez);
  }
  if (settings.timedAccess !== undefined) {
    const timedAccess = parseTimedAccessSettings(settings.timedAccess);
    normalized.timedAccess = timedAccess.ok ? timedAccess.settings : undefined;
  }
  if (settings.mediaGallery !== undefined) {
    normalized.mediaGallery = normalizeMediaGallerySettings(
      settings.mediaGallery,
    );
  }
  normalized.projectDirectoryStorage =
    settings.projectDirectoryStorage === "project"
      ? "project"
      : DEFAULT_SERVER_SETTINGS.projectDirectoryStorage;
  normalized.toolResultMediaPreservation =
    settings.toolResultMediaPreservation === "preserve"
      ? "preserve"
      : DEFAULT_SERVER_SETTINGS.toolResultMediaPreservation;
  // An invalid saved policy is left for the launch-time check to refuse.
  if (
    settings.limitedUserInstructions &&
    !limitedUserInstructionsError(settings.limitedUserInstructions)
  ) {
    normalized.limitedUserInstructions =
      upgradeUntouchedLimitedUserInstructions(settings.limitedUserInstructions);
  }
  normalized.hostProcessObservabilityEnabled =
    typeof settings.hostProcessObservabilityEnabled === "boolean"
      ? settings.hostProcessObservabilityEnabled
      : DEFAULT_SERVER_SETTINGS.hostProcessObservabilityEnabled;
  normalized.codexReasoningSummary = isCodexReasoningSummary(
    settings.codexReasoningSummary,
  )
    ? settings.codexReasoningSummary
    : DEFAULT_CODEX_REASONING_SUMMARY;
  normalized.codexPlanToolMode = isCodexPlanToolMode(settings.codexPlanToolMode)
    ? settings.codexPlanToolMode
    : undefined;
  normalized.steeringModes =
    parseSteeringModeSettings(settings.steeringModes) ?? undefined;
  normalized.codexCyberAccessProgram = isCodexCyberAccessProgram(
    settings.codexCyberAccessProgram,
  )
    ? settings.codexCyberAccessProgram
    : undefined;
  normalized.codexReloadSafeSessions =
    typeof settings.codexReloadSafeSessions === "boolean"
      ? settings.codexReloadSafeSessions
      : DEFAULT_SERVER_SETTINGS.codexReloadSafeSessions;
  normalized.mcpAppViews =
    typeof settings.mcpAppViews === "boolean"
      ? settings.mcpAppViews
      : DEFAULT_SERVER_SETTINGS.mcpAppViews;
  normalized.idleReapHours = isIdleReapHours(settings.idleReapHours)
    ? normalizeIdleReapHours(settings.idleReapHours)
    : undefined;
  normalized.idleReapAtCacheExpiry = settings.idleReapAtCacheExpiry === true;
  normalized.hostAwakeMode = isHostAwakeMode(settings.hostAwakeMode)
    ? settings.hostAwakeMode
    : DEFAULT_SERVER_SETTINGS.hostAwakeMode;
  normalized.hostAwakeBatteryFloorPercent = isHostAwakeBatteryFloorPercent(
    settings.hostAwakeBatteryFloorPercent,
  )
    ? settings.hostAwakeBatteryFloorPercent
    : DEFAULT_SERVER_SETTINGS.hostAwakeBatteryFloorPercent;
  normalized.clientDefaults = mergeLoadedClientDefaults(
    settings.clientDefaults,
  );
  normalized.speechVoiceBackends =
    parseSpeechVoiceBackends(settings.speechVoiceBackends) ??
    DEFAULT_SERVER_SETTINGS.speechVoiceBackends;
  normalized.speechWhisperGpu =
    typeof settings.speechWhisperGpu === "boolean"
      ? settings.speechWhisperGpu
      : undefined;
  normalized.claudeAdditionalModels =
    parseClaudeAdditionalModelSelections(settings.claudeAdditionalModels) ??
    undefined;
  normalized.claudeAutoCompactPercentOverride =
    typeof settings.claudeAutoCompactPercentOverride === "number" &&
    Number.isInteger(settings.claudeAutoCompactPercentOverride) &&
    settings.claudeAutoCompactPercentOverride >= 1 &&
    settings.claudeAutoCompactPercentOverride <= 100
      ? settings.claudeAutoCompactPercentOverride
      : undefined;
  normalized.claudeSteerBackgroundBash =
    settings.claudeSteerBackgroundBash === undefined
      ? DEFAULT_CLAUDE_STEER_BACKGROUND_BASH
      : (parseClaudeSteerBackgroundBashSettings(
          settings.claudeSteerBackgroundBash,
        ) ?? { allowRegex: "", denyRegex: "" });
  const gatewayStartCommand = settings.claudeGatewayStartCommand;
  normalized.claudeGatewayStartCommand =
    typeof gatewayStartCommand === "string" &&
    gatewayStartCommand.length <= MAX_CLAUDE_GATEWAY_START_COMMAND_LENGTH &&
    !gatewayStartCommand.includes("\0") &&
    gatewayStartCommand.trim()
      ? gatewayStartCommand.trim()
      : undefined;
  // The services list and the legacy single-gateway keys are two views of the
  // same configuration; keep them in agreement on every load.
  const reconciledGateways = reconcileGatewaySettings(
    parseGatewayServices(settings.gatewayServices) ?? [],
    typeof settings.defaultGatewayServiceId === "string"
      ? settings.defaultGatewayServiceId
      : undefined,
    {
      ...(settings.claudeGatewayUrl
        ? { claudeGatewayUrl: settings.claudeGatewayUrl }
        : {}),
      ...(normalized.claudeGatewayStartCommand
        ? { claudeGatewayStartCommand: normalized.claudeGatewayStartCommand }
        : {}),
    },
    // YA always saves the two in agreement, so stored legacy keys that differ
    // were written by a server too old to know the list. An absent one says
    // nothing, and must not clear what the list still shows.
    {
      legacyUrlEdited: Boolean(settings.claudeGatewayUrl),
      legacyCommandEdited: Boolean(normalized.claudeGatewayStartCommand),
    },
  );
  normalized.gatewayServices = reconciledGateways.services;
  normalized.defaultGatewayServiceId = reconciledGateways.defaultServiceId;
  normalized.claudeGatewayUrl = reconciledGateways.claudeGatewayUrl;
  normalized.claudeGatewayStartCommand =
    reconciledGateways.claudeGatewayStartCommand;
  normalized.claudeGatewayDisableAgent =
    typeof settings.claudeGatewayDisableAgent === "boolean"
      ? settings.claudeGatewayDisableAgent
      : DEFAULT_SERVER_SETTINGS.claudeGatewayDisableAgent;
  normalized.claudeGatewayDisablePlanMode =
    typeof settings.claudeGatewayDisablePlanMode === "boolean"
      ? settings.claudeGatewayDisablePlanMode
      : DEFAULT_SERVER_SETTINGS.claudeGatewayDisablePlanMode;
  normalized.subagentMaxDepth = isSubagentMaxDepth(settings.subagentMaxDepth)
    ? settings.subagentMaxDepth
    : DEFAULT_SUBAGENT_MAX_DEPTH;
  if (!normalized.yaClientBaseUrl && normalized.publicShareViewerBaseUrl) {
    try {
      normalized.yaClientBaseUrl = normalizeYaClientBaseUrlFromShareViewerUrl(
        normalized.publicShareViewerBaseUrl,
      );
      delete normalized.publicShareViewerBaseUrl;
    } catch {
      // Leave invalid legacy values for the status endpoint to report clearly.
    }
  }
  normalized.cacheMissBilling = {
    ...DEFAULT_CACHE_MISS_BILLING_SETTINGS,
    ...settings.cacheMissBilling,
    providerFreshWindowMinutes: {
      ...DEFAULT_CACHE_MISS_BILLING_SETTINGS.providerFreshWindowMinutes,
      ...settings.cacheMissBilling?.providerFreshWindowMinutes,
    },
  };
  normalized.projectQueueQuietSeconds =
    clampProjectQueueQuietSeconds(settings.projectQueueQuietSeconds) ??
    DEFAULT_PROJECT_QUEUE_QUIET_SECONDS;
  normalized.clearloopInactivitySeconds =
    clampClearloopInactivitySeconds(settings.clearloopInactivitySeconds) ??
    DEFAULT_CLEARLOOP_INACTIVITY_SECONDS;
  normalized.sourceReviewSubmissionsEnabled =
    typeof settings.sourceReviewSubmissionsEnabled === "boolean"
      ? settings.sourceReviewSubmissionsEnabled
      : DEFAULT_SERVER_SETTINGS.sourceReviewSubmissionsEnabled;
  // Only an explicit choice turns this protection off.
  normalized.agentSessionsWithoutMcp =
    settings.agentSessionsWithoutMcp !== false;
  normalized.providerHostAutoRollover =
    settings.providerHostAutoRollover === true;
  normalized.liveWorktreeMonitoringEnabled =
    typeof settings.liveWorktreeMonitoringEnabled === "boolean"
      ? settings.liveWorktreeMonitoringEnabled
      : DEFAULT_SERVER_SETTINGS.liveWorktreeMonitoringEnabled;
  normalized.sourceReviewResponseTurns =
    typeof settings.sourceReviewResponseTurns === "number" &&
    Number.isInteger(settings.sourceReviewResponseTurns) &&
    settings.sourceReviewResponseTurns >= MIN_SOURCE_REVIEW_RESPONSE_TURNS &&
    settings.sourceReviewResponseTurns <= MAX_SOURCE_REVIEW_RESPONSE_TURNS
      ? settings.sourceReviewResponseTurns
      : DEFAULT_SOURCE_REVIEW_RESPONSE_TURNS;
  normalized.wakeTurnsEnabled =
    typeof settings.wakeTurnsEnabled === "boolean"
      ? settings.wakeTurnsEnabled
      : DEFAULT_SERVER_SETTINGS.wakeTurnsEnabled;
  normalized.instructionRestoration =
    parseInstructionRestorationSettings(settings.instructionRestoration) ??
    DEFAULT_INSTRUCTION_RESTORATION;
  normalized.longContextEffortWarning =
    parseLongContextEffortWarningSettings(settings.longContextEffortWarning) ??
    DEFAULT_LONG_CONTEXT_EFFORT_WARNING_SETTINGS;
  return normalized;
}

/** Stored state with version for migrations */
interface SettingsState {
  version: number;
  settings: ServerSettings;
}

export interface ServerSettingsServiceOptions {
  dataDir: string;
  logger?: Pick<Console, "error">;
}

export type ServerSettingsChangeListener = (
  settings: Readonly<ServerSettings>,
  previousSettings: Readonly<ServerSettings>,
) => void;

/** The file was replaced, but its directory durability could not be confirmed. */
export class CommittedSettingsSaveError extends Error {
  constructor(
    readonly settings: ServerSettings,
    cause: unknown,
  ) {
    super("Settings were saved, but crash durability could not be confirmed", {
      cause,
    });
  }
}

export class ServerSettingsService {
  private state: SettingsState;
  private dataDir: string;
  private filePath: string;
  private initialized = false;
  get dataDirectory(): string {
    return this.dataDir;
  }
  private updateTail: Promise<void> = Promise.resolve();
  private readonly changeListeners = new Set<ServerSettingsChangeListener>();
  private readonly logger: Pick<Console, "error">;

  constructor(options: ServerSettingsServiceOptions) {
    this.dataDir = options.dataDir;
    this.filePath = path.join(this.dataDir, "server-settings.json");
    this.logger = options.logger ?? console;
    this.state = {
      version: CURRENT_VERSION,
      settings: DEFAULT_SERVER_SETTINGS,
    };
  }

  /**
   * Initialize the service by loading state from disk.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      await fs.mkdir(this.dataDir, { recursive: true });

      const content = await fs.readFile(this.filePath, "utf-8");
      const parsed = JSON.parse(content) as SettingsState;

      if (parsed.version === CURRENT_VERSION) {
        // Merge with defaults in case new settings were added
        this.state = {
          version: CURRENT_VERSION,
          settings: normalizeLoadedSettings(parsed.settings),
        };
      } else {
        // Future: handle migrations
        this.state = {
          version: CURRENT_VERSION,
          settings: normalizeLoadedSettings(parsed.settings),
        };
        await this.doSave(this.state);
      }
    } catch (error) {
      if (error instanceof CommittedSettingsSaveError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(
          "[ServerSettingsService] Failed to load settings, using defaults:",
          error,
        );
      }
      this.state = {
        version: CURRENT_VERSION,
        settings: DEFAULT_SERVER_SETTINGS,
      };
    }

    this.initialized = true;
    this.publishDeferredDelivery();
  }

  /** Push deferred-delivery settings to the supervisor's live bridge. */
  private publishDeferredDelivery(): void {
    publishDeferredDeliverySettings({
      deferredJoinWindowSeconds: this.state.settings.deferredJoinWindowSeconds,
      composeAnchorsEnabled: this.state.settings.composeAnchorsEnabled,
      turnTimestamps: this.state.settings.turnTimestamps,
      composerSteerTakes: this.state.settings.composerSteerTakes,
      combineSteeredMessages: this.state.settings.combineSteeredMessages,
    });
  }

  /**
   * Get all settings.
   */
  getSettings(): ServerSettings {
    this.ensureInitialized();
    return { ...this.state.settings };
  }

  /**
   * Get a specific setting.
   */
  getSetting<K extends keyof ServerSettings>(key: K): ServerSettings[K] {
    this.ensureInitialized();
    return this.state.settings[key];
  }

  /**
   * Observe live settings changes for process-local resources whose lifetime
   * follows a setting.
   */
  onSettingsChanged(listener: ServerSettingsChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /**
   * Update settings.
   */
  updateSettings(updates: Partial<ServerSettings>): Promise<ServerSettings> {
    this.ensureInitialized();
    const operation = this.updateTail.then(async () => {
      const previousSettings = this.state.settings;
      const merged: ServerSettings = {
        ...previousSettings,
        ...updates,
      };
      // The services list and the legacy single-gateway keys are two views of
      // one configuration, so an edit to either has to settle both before the
      // save — the runtime reads this result, not the reloaded file.
      const reconciledGateways = reconcileGatewaySettings(
        merged.gatewayServices ?? [],
        merged.defaultGatewayServiceId,
        {
          ...(merged.claudeGatewayUrl
            ? { claudeGatewayUrl: merged.claudeGatewayUrl }
            : {}),
          ...(merged.claudeGatewayStartCommand
            ? { claudeGatewayStartCommand: merged.claudeGatewayStartCommand }
            : {}),
        },
        {
          legacyUrlEdited: "claudeGatewayUrl" in updates,
          legacyCommandEdited: "claudeGatewayStartCommand" in updates,
        },
      );
      const nextState: SettingsState = {
        version: CURRENT_VERSION,
        settings: {
          ...merged,
          gatewayServices: reconciledGateways.services,
          defaultGatewayServiceId: reconciledGateways.defaultServiceId,
          claudeGatewayUrl: reconciledGateways.claudeGatewayUrl,
          claudeGatewayStartCommand:
            reconciledGateways.claudeGatewayStartCommand,
        },
      };
      let durabilityError: CommittedSettingsSaveError | undefined;
      try {
        await this.doSave(nextState);
      } catch (error) {
        if (!(error instanceof CommittedSettingsSaveError)) throw error;
        durabilityError = error;
      }
      this.state = nextState;

      const settings = { ...nextState.settings };
      const previous = { ...previousSettings };
      for (const listener of this.changeListeners) {
        listener(settings, previous);
      }
      this.publishDeferredDelivery();
      if (durabilityError) throw durabilityError;
      return settings;
    });
    this.updateTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /**
   * Ensure service is initialized.
   */
  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new Error(
        "ServerSettingsService not initialized. Call initialize() first.",
      );
    }
  }

  private async doSave(state: SettingsState): Promise<void> {
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    let published = false;
    try {
      const file = await fs.open(temporaryPath, "wx", 0o600);
      try {
        await file.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf-8");
        await file.sync();
      } finally {
        await file.close();
      }
      await fs.rename(temporaryPath, this.filePath);
      published = true;
      await syncDirectory(this.dataDir);
    } catch (error) {
      this.logger.error(
        "[ServerSettingsService] Failed to save settings:",
        error,
      );
      if (published) {
        throw new CommittedSettingsSaveError({ ...state.settings }, error);
      }
      throw error;
    } finally {
      if (!published) {
        await fs.unlink(temporaryPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    }
  }
}
