import {
  PROVIDER_SUBAGENT_STATE_LIMIT,
  type ProviderSubagentState,
} from "@yep-anywhere/shared/provider-child-status";

/**
 * Latest reported state of the subagents one provider process launched, as
 * published on its retention snapshot. A child missing from it is unknown.
 */
export class SubagentStates {
  // Bounded by PROVIDER_SUBAGENT_STATE_LIMIT; ended children leave first.
  private readonly states = new Map<string, ProviderSubagentState>();

  status(id: string): ProviderSubagentState["status"] | undefined {
    return this.states.get(id)?.status;
  }

  /** Returns whether the record changed. */
  set(id: string, status: ProviderSubagentState["status"]): boolean {
    if (this.status(id) === status) return false;
    this.states.delete(id);
    if (this.states.size >= PROVIDER_SUBAGENT_STATE_LIMIT) {
      const states = [...this.states.values()];
      const evicted =
        states.find((state) => state.status !== "running") ?? states[0]!;
      this.states.delete(evicted.id);
    }
    this.states.set(id, { id, status });
    return true;
  }

  forget(id: string): boolean {
    return this.states.delete(id);
  }

  snapshot(): ProviderSubagentState[] | undefined {
    return this.states.size ? [...this.states.values()] : undefined;
  }
}
