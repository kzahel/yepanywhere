export type ProcessState = "idle" | "in-turn" | "waiting-input";
export function parseProcessState(value: unknown): ProcessState | null {
  if (value === "idle" || value === "in-turn" || value === "waiting-input") {
    return value;
  }
  return null;
}
