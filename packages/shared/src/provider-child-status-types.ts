/** What a provider-launched child is doing, or how its latest run ended. */
export type ProviderChildStatus =
  | "running"
  | "completed"
  | "failed"
  | "interrupted";

/** One child's latest state as its provider process reported it. */
export interface ProviderSubagentState {
  /** The provider-native child id, as on `ProviderChildSessionSummary.id`. */
  id: string;
  /** `settled`: reported to have stopped, without saying how. */
  status: ProviderChildStatus | "settled";
}
