/**
 * Specs that `playwright.config.ts` ignores because another configuration owns
 * them. `scripts/e2e-shard-plan.mjs` reads this too, so shards and the suite
 * budget count only what the default suite runs.
 */
export const specsOutsideDefaultSuite = [
  // Real native app qualification has its own configuration and cost budget.
  "native-app-reload.spec.ts",
  "native-input-identity.spec.ts",
  // Runs against the static demo bundle; see playwright.demo.config.ts.
  "demo.spec.ts",
];
