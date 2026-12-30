/**
 * Live deferred-delivery settings bridge.
 *
 * ServerSettingsService publishes the operator's UI-configurable values here
 * so Process can consult them at each delivery boundary without plumbing the
 * service through Supervisor. Unset fields fall back to env config
 * (`YEP_DEFERRED_JOIN_WINDOW_S`, `YEP_COMPOSE_ANCHORS`); both default off —
 * vanilla delivery is one verbatim queued turn per delivery boundary
 * (topics/vanilla-defaults.md, topics/compose-time-context-anchors.md).
 */
import {
  type ComposerSteerTakes,
  resolveComposerSteerTakes,
} from "@yep-anywhere/shared";
import { loadConfig } from "../config.js";

export interface DeferredDeliverySettings {
  /**
   * Max seconds between consecutive compose times for queued turns to join
   * into one `--------`-joined provider turn at a delivery boundary.
   * 0 = never join.
   */
  joinWindowSeconds: number;
  /** Prepend `(Ns ago)` / `(Ms later)` compose-time staleness anchors. */
  composeAnchors: boolean;
  /**
   * Absolute `[sent <ISO>]` compose-time markers on provider-bound user
   * turns. Server setting `turnTimestamps` when set, else env
   * `YEP_TURN_TIMESTAMPS=before|after`.
   */
  turnTimestamps: "off" | "before" | "after";
  /** Queued input that a person's Steer from the composer takes with it. */
  composerSteerTakes: ComposerSteerTakes;
  /** Join messages steered together into one turn; false sends each by itself. */
  combineSteered: boolean;
}

let published: Partial<DeferredDeliverySettings> = {};

/** A non-negative finite seconds value, else undefined (treated as unset). */
function sanitizeJoinWindowSeconds(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

/**
 * Publish the server-settings values (undefined fields fall back to env).
 * Called by ServerSettingsService on load and on every settings update.
 */
export function publishDeferredDeliverySettings(settings: {
  deferredJoinWindowSeconds?: number;
  composeAnchorsEnabled?: boolean;
  turnTimestamps?: "off" | "before" | "after";
  composerSteerTakes?: ComposerSteerTakes;
  combineSteeredMessages?: boolean;
}): void {
  published = {
    joinWindowSeconds: sanitizeJoinWindowSeconds(
      settings.deferredJoinWindowSeconds,
    ),
    composeAnchors:
      typeof settings.composeAnchorsEnabled === "boolean"
        ? settings.composeAnchorsEnabled
        : undefined,
    turnTimestamps:
      settings.turnTimestamps === "off" ||
      settings.turnTimestamps === "before" ||
      settings.turnTimestamps === "after"
        ? settings.turnTimestamps
        : undefined,
    composerSteerTakes: settings.composerSteerTakes,
    combineSteered: settings.combineSteeredMessages,
  };
}

/** Effective settings: published server settings, then env config. */
function resolveDeferredDeliverySettings(): Omit<
  DeferredDeliverySettings,
  "composerSteerTakes" | "combineSteered"
> {
  const config = loadConfig();
  return {
    joinWindowSeconds:
      published.joinWindowSeconds ?? config.deferredJoinWindowSeconds,
    composeAnchors: published.composeAnchors ?? config.composeAnchors,
    turnTimestamps: published.turnTimestamps ?? config.turnTimestamps,
  };
}

/**
 * Deferred (queued-while-busy) delivery behavior overrides (tests). Unset
 * fields resolve from server settings then env config — both default off, so
 * vanilla delivery promotes one verbatim deferred turn per delivery boundary
 * (see topics/vanilla-defaults.md and supervisor/deferredDeliverySettings.ts).
 */
export interface DeferredDeliveryOptions {
  /**
   * Max seconds between consecutive compose times for deferred turns to join
   * into one provider turn with `--------` separators. 0 = never join.
   */
  joinWindowSeconds?: number;
  /** Prepend `(Ns ago)` / `(Ms later)` compose-time staleness anchors. */
  composeAnchors?: boolean;
  /** Absolute `[sent <ISO>]` markers on provider-bound user turns. */
  turnTimestamps?: "off" | "before" | "after";
  /** Queued input that a composer Steer takes with it. */
  composerSteerTakes?: ComposerSteerTakes;
  /** Join messages steered together into one turn. Default false. */
  combineSteered?: boolean;
}

/**
 * Deferred-delivery knobs, resolved per call (so live settings changes
 * apply) from constructor overrides, then published server settings, then
 * env config. Both default off: vanilla delivery is one verbatim deferred
 * turn per delivery boundary (topics/vanilla-defaults.md).
 */
export function resolveDeferredDelivery(
  overrides: DeferredDeliveryOptions | undefined,
): DeferredDeliverySettings {
  const settings = resolveExceptComposerSteer(overrides);
  return {
    ...settings,
    composerSteerTakes: resolveComposerSteerTakes(
      overrides?.composerSteerTakes ?? published.composerSteerTakes,
      settings.joinWindowSeconds,
    ),
    combineSteered:
      overrides?.combineSteered ?? published.combineSteered ?? false,
  };
}

function resolveExceptComposerSteer(
  overrides: DeferredDeliveryOptions | undefined,
): Omit<DeferredDeliverySettings, "composerSteerTakes" | "combineSteered"> {
  if (
    overrides?.joinWindowSeconds !== undefined &&
    overrides?.composeAnchors !== undefined &&
    overrides?.turnTimestamps !== undefined
  ) {
    return {
      joinWindowSeconds: overrides.joinWindowSeconds,
      composeAnchors: overrides.composeAnchors,
      turnTimestamps: overrides.turnTimestamps,
    };
  }
  const resolved = resolveDeferredDeliverySettings();
  return {
    joinWindowSeconds:
      overrides?.joinWindowSeconds ?? resolved.joinWindowSeconds,
    composeAnchors: overrides?.composeAnchors ?? resolved.composeAnchors,
    turnTimestamps: overrides?.turnTimestamps ?? resolved.turnTimestamps,
  };
}
