import {
  nativeTestReporters,
  runNativeQualification,
} from "./run-native-qualification.mjs";

const userArgs = process.argv.slice(2);
const hasWorkerCap = userArgs.some(
  (arg) => arg === "--maxWorkers" || arg.startsWith("--maxWorkers="),
);
// Match CI's qualified 2-worker concurrency by default so local runs don't
// saturate CPU/I/O spawning 4 heavy native CLIs simultaneously.
const workerArgs = hasWorkerCap ? [] : ["--maxWorkers=2"];

// Run the same selected suite on POSIX and Windows without shell env syntax.
process.exitCode = await runNativeQualification(
  ["test:providers", ...workerArgs, ...nativeTestReporters(), ...userArgs],
  { YEP_NATIVE_TEST_PROVIDERS: "all" },
  "nativeProviderHost",
);
