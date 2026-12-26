/**
 * The provider SQLite worker behind a file barrier: a performance-suite run
 * creates `hold` to make every provider database job block this thread, as a
 * hung network filesystem would, and removes it to let them go. Only
 * `perf-provider-sqlite-barrier.ts` starts it, and only for a tracked run.
 */
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parentPort } from "node:worker_threads";

const POLL_MS = 20;
/** Below the host's stall limit, so an abandoned barrier recycles nothing. */
const MAX_HOLD_MS = 12_000;

const barrier = process.env.YA_PERF_PROVIDER_SQLITE_BARRIER;
const hold = join(barrier, "hold");
const held = join(barrier, "held");
const pause = new Int32Array(new SharedArrayBuffer(4));

function waitForRelease(request) {
  if (!existsSync(hold)) return;
  appendFileSync(held, `${request.op}\n`);
  const deadline = performance.now() + MAX_HOLD_MS;
  while (existsSync(hold)) {
    if (performance.now() > deadline) {
      appendFileSync(held, "expired\n");
      return;
    }
    Atomics.wait(pause, 0, 0, POLL_MS);
  }
}

const listen = parentPort.on;
parentPort.on = function (event, listener) {
  return listen.call(
    this,
    event,
    event !== "message"
      ? listener
      : (request) => {
          waitForRelease(request);
          listener(request);
        },
  );
};
await import("./provider-sqlite-worker.mjs");
