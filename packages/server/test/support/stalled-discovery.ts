import { vi } from "vitest";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import type { Project } from "../../src/supervisor/types.js";

type RetainedProjects = Awaited<
  ReturnType<ProjectScanner["readRetainedProjects"]>
>;

/**
 * A scanner as it is after a restart: `retained` is known at once, and
 * `listProjects` stays pending until `settle` names what discovery found.
 */
export function stalledDiscovery(
  retained: readonly Project[],
  view: Partial<RetainedProjects> = {},
) {
  const reached = Promise.withResolvers<void>();
  const discovery = Promise.withResolvers<Project[]>();
  const listProjects = vi.fn(() => {
    reached.resolve();
    return discovery.promise;
  });
  const readRetainedProjects = vi.fn(async () => ({
    projects: [...retained],
    complete: false,
    refreshing: true,
    ...view,
  }));
  return {
    listProjects,
    readRetainedProjects,
    settle: discovery.resolve,
    /** Whether `answer` waits for discovery or arrives without it. */
    outcome: (answer: Promise<unknown>) =>
      Promise.race([
        reached.promise.then(() => "waits" as const),
        answer.then(() => "answers" as const),
      ]),
  };
}
