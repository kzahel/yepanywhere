import type { Process } from "./Process.js";
import type { ProcessInfo } from "./types.js";

/** Maximum number of terminated processes to retain */
const MAX_TERMINATED_PROCESSES = 50;

/** How long to retain terminated process info (10 minutes) */
const TERMINATED_RETENTION_MS = 10 * 60 * 1000;

/** Bounded snapshots of recently stopped processes, one per session. */
export class StoppedProcessHistory {
  private terminatedProcesses: ProcessInfo[] = [];

  /**
   * Add a terminated process to the tracking list.
   * Prunes old entries and caps at MAX_TERMINATED_PROCESSES.
   */
  addTerminatedProcess(info: ProcessInfo): void {
    // A YA session has one canonical row. Restarting or reaping another
    // provider process replaces its older stopped-process snapshot.
    this.terminatedProcesses = this.terminatedProcesses.filter(
      (existing) => existing.sessionId !== info.sessionId,
    );
    this.terminatedProcesses.push(info);

    // Cap at max entries
    if (this.terminatedProcesses.length > MAX_TERMINATED_PROCESSES) {
      this.terminatedProcesses = this.terminatedProcesses.slice(
        -MAX_TERMINATED_PROCESSES,
      );
    }
  }

  /**
   * Get recently terminated processes (within retention window).
   * Prunes expired entries before returning.
   */
  getRecentlyTerminatedProcesses(
    liveProcesses: Iterable<Process>,
  ): ProcessInfo[] {
    const now = Date.now();
    const cutoff = now - TERMINATED_RETENTION_MS;

    const activeSessionIds = new Set(
      [...liveProcesses].map((process) => process.sessionId),
    );
    const seenSessionIds = new Set<string>();
    const canonicalStopped: ProcessInfo[] = [];

    // Walk newest-first so an already-populated history also heals to one
    // stopped row per session. A currently active row always wins.
    for (let index = this.terminatedProcesses.length - 1; index >= 0; index--) {
      const process = this.terminatedProcesses[index];
      if (!process?.terminatedAt) continue;
      if (new Date(process.terminatedAt).getTime() <= cutoff) continue;
      if (activeSessionIds.has(process.sessionId)) continue;
      if (seenSessionIds.has(process.sessionId)) continue;
      seenSessionIds.add(process.sessionId);
      canonicalStopped.push(process);
    }
    this.terminatedProcesses = canonicalStopped.reverse();

    return [...this.terminatedProcesses];
  }
}
