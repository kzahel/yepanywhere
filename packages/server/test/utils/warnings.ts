import { expect, vi } from "vitest";
import { getLogger } from "../../src/logging/logger.js";

type Payload = Record<string, unknown> & { event?: string };

/** Records structured warnings; restore with `vi.restoreAllMocks()`. */
export function captureWarnings() {
  const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
  const all = () => warn.mock.calls.map(([payload]) => payload as Payload);
  return {
    all,
    of: (event: string) => all().filter((payload) => payload.event === event),
    clear: () => warn.mockClear(),
  };
}

/** `secrets` are paths, IDs that encode them, and content the log must omit. */
export function expectWithout(
  payloads: readonly unknown[],
  ...secrets: readonly string[]
): void {
  const text = JSON.stringify(payloads);
  for (const secret of secrets) expect(text).not.toContain(secret);
  // Nor any other absolute path; a route template is the one thing like it.
  expect(text).not.toMatch(/"(?:\/(?!api\/|v0\/)|[A-Za-z]:\\)[^"]*[/\\]/);
}

/** `performance.now()` that also moves by `advance(ms)`, so nothing waits. */
export function skewableClock() {
  const now = performance.now.bind(performance);
  let skew = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now() + skew);
  return {
    advance: (ms: number) => {
      skew += ms;
    },
  };
}
