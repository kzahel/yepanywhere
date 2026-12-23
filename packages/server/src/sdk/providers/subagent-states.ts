import {
  PROVIDER_SUBAGENT_STATE_LIMIT,
  type ProviderChildStatus,
  type ProviderSubagentState,
} from "@yep-anywhere/shared/provider-child-status";

/**
 * Latest reported state of the subagents one provider process launched, as
 * published on its retention snapshot. Nothing is published until the
 * provider is known to report subagent lifecycle, because from then on a
 * child missing from the record reads as not running.
 */
export class SubagentStates {
  // Bounded by PROVIDER_SUBAGENT_STATE_LIMIT; ended children leave first.
  private readonly states = new Map<string, ProviderSubagentState>();
  private reporting = false;

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** The provider reports lifecycle. Returns whether that was news. */
  markReporting(): boolean {
    if (this.reporting) return false;
    this.reporting = true;
    return true;
  }

  status(id: string): ProviderChildStatus | undefined {
    return this.states.get(id)?.status;
  }

  set(id: string, status: ProviderChildStatus): boolean {
    const news = this.markReporting();
    if (this.states.get(id)?.status === status) return news;
    this.states.delete(id);
    if (this.states.size >= PROVIDER_SUBAGENT_STATE_LIMIT) {
      const [oldest] = this.states.keys();
      const ended = [...this.states.values()].find(
        (state) => state.status !== "running",
      );
      this.states.delete(ended?.id ?? oldest!);
    }
    this.states.set(id, { id, status, at: this.now().toISOString() });
    return true;
  }

  forget(id: string): boolean {
    return this.states.delete(id);
  }

  /** The process running them is gone; how they ended was not reported. */
  forgetRunning(): boolean {
    let changed = false;
    for (const { id, status } of this.states.values())
      if (status === "running") changed = this.states.delete(id) || changed;
    return changed;
  }

  snapshot(): ProviderSubagentState[] | undefined {
    return this.reporting ? [...this.states.values()] : undefined;
  }
}
