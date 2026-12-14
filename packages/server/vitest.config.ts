import { defineConfig } from "vitest/config";

const [nodeMajor = 0, nodeMinor = 0] = process.versions.node
  .split(".")
  .map((part) => Number.parseInt(part, 10));
const supportsDisableWarning =
  nodeMajor > 20 || (nodeMajor === 20 && nodeMinor >= 13);
const testExecArgv = supportsDisableWarning
  ? ["--disable-warning=ExperimentalWarning"]
  : [];

// Server tests that CI already runs on ubuntu-latest (as well as macOS and
// Windows) in dedicated jobs (`provider-host-native` and `persistence-native`).
// Local `pnpm test` runs everything; CI `unit-tests` sets
// YEP_CI_SKIP_DEDICATED_SERVER_TESTS=1 to avoid repeating ~4 minutes of
// process-spawning server tests under 4-worker contention.
const DEDICATED_CI_SERVER_TEST_EXCLUDES = [
  "test/scripts/provider-process-identity.test.mjs",
  "test/scripts/dev-reload.test.mjs",
  "test/scripts/dev-reload-portable.test.mjs",
  "test/scripts/provider-host-ownership.test.mjs",
  "test/scripts/provider-host-system.test.mjs",
  "test/scripts/e2e-host-launch.test.ts",
  "test/scripts/e2e-offline-runtime.test.ts",
  "test/sdk/providers/provider-runtime-host.test.ts",
  "test/sdk/providers/provider-host-status.test.ts",
  "test/api/codex-compact.test.ts",
  "test/process.queued-compaction.test.ts",
  "test/supervisor/queued-compaction.test.ts",
  "test/agent-tools/**",
];

export default defineConfig({
  resolve: {
    conditions: ["source"],
  },
  // Vite 6+ resolves Vitest's `node` environment through `ssr.resolve.conditions`
  // rather than `resolve.conditions`. Keep `"source"` ahead of Node defaults so
  // server tests resolve workspace packages directly from source.
  ssr: {
    resolve: {
      conditions: ["source", "module", "node", "development|production"],
    },
  },
  test: {
    exclude: [
      "node_modules/**",
      "dist/**",
      ...(process.env.YEP_CI_SKIP_DEDICATED_SERVER_TESTS === "1"
        ? DEDICATED_CI_SERVER_TEST_EXCLUDES
        : []),
    ],
    env: {
      // Fail a caller that prepares SQLite statements per call instead of
      // reusing one. Node cannot show that leak (StatementSync has no
      // finalize), while Bun retains every statement until close, so without
      // this the ordinary test path cannot catch it. Not a config.ts knob, so
      // hermetic-env leaves it alone. See packages/shared/src/sqlite.ts.
      YEP_SQLITE_STATEMENT_CEILING: "64",
    },
    // Strip developer-shell config env (e.g. YEP_DEFERRED_JOIN_WINDOW_S) before
    // each file so the suite reproduces identically everywhere. See the setup file.
    setupFiles: ["./test/setup/hermetic-env.ts"],
    passWithNoTests: true,
    maxWorkers: 4,
    // Root-invoked runs group projects by this order, and projects in one
    // group must share maxWorkers; client, shared and relay use other limits.
    sequence: { groupOrder: 2 },
    // node:sqlite (opencode-db-reader, a deliberate zero-native-dependency
    // choice with guarded fallbacks) makes Node print an ExperimentalWarning
    // per worker. Silence it in test output only, so real warnings stay
    // visible; production server logs still show Node's notice. The flag
    // is supported at the Node 22.16 server floor. Keep the acceptance check
    // for alternate runtimes; this test-only setting never affects the server.
    execArgv: testExecArgv,
  },
});
