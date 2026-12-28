/**
 * Names what a provider worker is doing before it reports ready, so a startup
 * that stalls or is stopped says where the time went. Code shared with the
 * server may call `enterStartupPhase` freely: it does nothing unless this
 * process installed a tracker.
 */
export class StartupPhaseTracker {
  private readonly phases: { name: string; startedAt: number }[] = [];
  private readonly slowTimer: ReturnType<typeof setTimeout>;
  private finished = false;

  constructor(
    private readonly report: (line: string) => void,
    slowAfterMs: number,
  ) {
    this.slowTimer = setTimeout(
      () => report(`Startup is slow: ${this.describe()}`),
      slowAfterMs,
    );
    this.slowTimer.unref();
  }

  enter(name: string): void {
    if (this.finished) return;
    this.phases.push({ name, startedAt: performance.now() });
  }

  /** Startup succeeded; a later shutdown is not a startup failure. */
  ready(): void {
    this.finished = true;
    clearTimeout(this.slowTimer);
  }

  /** Startup failed or was stopped. Reports once, and never after `ready`. */
  stopped(reason: string): void {
    if (this.finished) return;
    this.report(`Startup did not finish (${reason}): ${this.describe()}`);
    this.ready();
  }

  private describe(): string {
    const now = performance.now();
    const active = this.phases.at(-1);
    if (!active) return "no phase entered";
    const elapsed = this.phases.map(({ name, startedAt }, index) => {
      const endedAt = this.phases[index + 1]?.startedAt ?? now;
      return `${name} ${Math.round(endedAt - startedAt)}ms`;
    });
    return `active phase "${active.name}"; ${elapsed.join(", ")}`;
  }
}

let current: StartupPhaseTracker | undefined;

export function trackStartupPhases(tracker: StartupPhaseTracker): void {
  current = tracker;
}

export function enterStartupPhase(name: string): void {
  current?.enter(name);
}
