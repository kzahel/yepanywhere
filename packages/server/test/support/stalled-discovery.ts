import { vi } from "vitest";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import type { Project } from "../../src/supervisor/types.js";

type RetainedProjects = Awaited<
  ReturnType<ProjectScanner["readRetainedProjects"]>
>;

/**
 * A scanner as it is after a restart: `retained` is known at once, and the
 * complete lists stay pending until `settle` names what discovery found.
 * `confirmed` is what an unauthenticated reader may use, if that is less.
 */
export function stalledDiscovery(
  retained: readonly Project[],
  view: Partial<RetainedProjects> = {},
) {
  const reached = Promise.withResolvers<void>();
  const discovery = Promise.withResolvers<{
    listed: Project[];
    confirmed: Project[];
  }>();
  const listProjects = vi.fn(async () => {
    reached.resolve();
    return (await discovery.promise).listed;
  });
  const listSettledProjects = vi.fn(async () => {
    reached.resolve();
    return (await discovery.promise).confirmed;
  });
  const readRetainedProjects = vi.fn(async () => ({
    projects: [...retained],
    complete: false,
    refreshing: true,
    ...view,
  }));
  return {
    listProjects,
    listSettledProjects,
    readRetainedProjects,
    settle: (listed: Project[], confirmed = listed) =>
      discovery.resolve({ listed, confirmed }),
    /** Whether `answer` waits for discovery or arrives without it. */
    outcome: (answer: Promise<unknown>) =>
      Promise.race([
        reached.promise.then(() => "waits" as const),
        answer.then(() => "answers" as const),
      ]),
  };
}
