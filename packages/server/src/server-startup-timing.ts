/** Record and log how long each startup phase takes. */
export function createStartupTiming() {
  const startupStart = Date.now();
  let lastStartupMark = startupStart;
  const startupTimings: Array<{
    phase: string;
    deltaMs: number;
    elapsedMs: number;
  }> = [];

  const markStartup = (phase: string): void => {
    const now = Date.now();
    const timing = {
      phase,
      deltaMs: now - lastStartupMark,
      elapsedMs: now - startupStart,
    };
    startupTimings.push(timing);
    lastStartupMark = now;
    console.log(
      `[Startup] ${timing.phase} (+${timing.deltaMs}ms, total ${timing.elapsedMs}ms)`,
    );
  };

  const logStartupSummary = (): void => {
    const totalStartupMs = Date.now() - startupStart;
    console.log(`[Startup] completed in ${totalStartupMs}ms`);
    console.log("[Startup] Timing summary:");
    for (const timing of startupTimings) {
      console.log(
        `- ${timing.phase}: +${timing.deltaMs}ms (total ${timing.elapsedMs}ms)`,
      );
    }
  };

  return { startupStart, markStartup, logStartupSummary };
}
