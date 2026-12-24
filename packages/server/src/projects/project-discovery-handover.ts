import { getLogger } from "../logging/logger.js";
import type { ProjectDiscoveryObservation } from "./project-discovery-observation.js";

const PROJECT_SCAN_SLOW_LOG_MS = 250;

type Family = ProjectDiscoveryObservation["roots"][number]["family"];

/**
 * How far a family's cached enumeration can be trusted at a handover:
 * - `covered`: dropped and re-walked under the epoch still in force, so every
 *   later change was reported and is already queued against the cache;
 * - `moved`: its watcher started, stopped or restarted since then, so changes
 *   may have gone unreported;
 * - `unobserved`: still unwatched, so only the cache's own TTL bounds it.
 */
export type EnumerationCoverage = "covered" | "moved" | "unobserved";

export type ProjectHandoverKind = "first-observed" | "changed";

export interface ProjectScanTiming {
  handover?: ProjectHandoverKind;
  /** Waiting for watcher startup and accepted appends, not discovery work. */
  observeMs: number;
  startedAt: number;
}

/**
 * A discovery is discarded when a session file changes while it runs, and the
 * next attempt is a handover again until one is accepted. This remembers the
 * epochs of the last handover, so a retry drops only the enumerations whose
 * observation moved since, not everything a busy host has just walked.
 */
export class ProjectDiscoveryHandover {
  /** One entry per native root, at most three. */
  private readonly epochs = new Map<Family, number | null>();
  /** Discarded handover attempts since a discovery was last accepted. */
  private discards = 0;

  /**
   * Classify each family and adopt `proof`. The caller must drop every `moved`
   * enumeration before it awaits; that is what makes a later `covered` true.
   */
  adopt(
    proof: ProjectDiscoveryObservation | undefined,
  ): ReadonlyMap<Family, EnumerationCoverage> {
    const coverage = new Map<Family, EnumerationCoverage>();
    for (const { family, epoch } of proof?.roots ?? []) {
      coverage.set(
        family,
        this.epochs.get(family) !== epoch
          ? "moved"
          : epoch === null
            ? "unobserved"
            : "covered",
      );
      this.epochs.set(family, epoch);
    }
    return coverage;
  }

  /**
   * Count a discarded handover attempt, and report any slow discovery. Other
   * discarded discoveries are ordinary invalidations and are not counted.
   */
  settle(
    timing: ProjectScanTiming,
    accepted: boolean,
    projectCount: number,
  ): void {
    if (!accepted && timing.handover) this.discards++;
    const handoverDiscards = this.discards;
    if (accepted) this.discards = 0;
    const durationMs = Math.round(performance.now() - timing.startedAt);
    if (durationMs < PROJECT_SCAN_SLOW_LOG_MS) return;
    getLogger().warn(
      {
        event: "project_scanner_slow",
        durationMs,
        observeMs: Math.round(timing.observeMs),
        handover: timing.handover ?? "none",
        handoverDiscards,
        accepted,
        projectCount,
      },
      "PROJECT_SCANNER: slow discovery",
    );
  }
}
