import { vi } from "vitest";

/**
 * Advance the fake clock until `assertion` holds. `vi.waitFor` also advances
 * a fake clock, but waits out each poll in real time as well.
 */
export async function advanceUntil(
  assertion: () => void,
  { stepMs = 10, limitMs = 10_000 } = {},
): Promise<void> {
  for (let elapsed = 0; elapsed < limitMs; elapsed += stepMs) {
    try {
      assertion();
      return;
    } catch {
      await vi.advanceTimersByTimeAsync(stepMs);
    }
  }
  assertion();
}
