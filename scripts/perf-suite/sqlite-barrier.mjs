/**
 * Holds a provider SQLite worker the way hung storage would. The harness makes
 * `hold` in a private directory to stop the worker before its next job, and
 * removes it to let go; the worker writes each job it stopped to `held`.
 *
 * Nothing in the product knows of this. A check starts the worker through
 * `holdJobs`, either from the server preload or as its host's `workerUrl`.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { threadId } from "node:worker_threads";

const POLL_MS = 20;
/** Below the host's stall limit, so an abandoned barrier recycles nothing. */
const MAX_HOLD_MS = 12_000;
// Windows has no such flag; `held` is checked again once it is open.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

const entry = (file) => lstatSync(file, { throwIfNoEntry: false });

function requirePrivateDirectory(directory) {
  const refuse = (why) => {
    throw new Error(`The SQLite barrier directory ${why}`);
  };
  if (!path.isAbsolute(directory)) refuse("must be an absolute path");
  const stats = entry(directory);
  if (!stats?.isDirectory()) refuse("must exist and not be a link");
  if (realpathSync(directory) !== path.resolve(directory))
    refuse("must not be reached through a link");
  if (process.getuid && stats.uid !== process.getuid())
    refuse("must belong to this user");
  if (process.platform !== "win32" && (stats.mode & 0o077) !== 0)
    refuse("must be closed to other users");
}

/** The barrier in `directory`, which must be this user's own and no link. */
export function openSqliteBarrier(directory) {
  requirePrivateDirectory(directory);
  const hold = path.join(directory, "hold");
  const held = path.join(directory, "held");
  return {
    isHeld() {
      const stats = entry(hold);
      if (stats && !stats.isFile())
        throw new Error("The SQLite barrier's `hold` is not a plain file");
      return stats !== undefined;
    },
    record(line) {
      requirePrivateDirectory(directory);
      if (entry(held)?.isSymbolicLink())
        throw new Error("The SQLite barrier's `held` is a link");
      const { O_APPEND, O_CREAT, O_WRONLY } = constants;
      const descriptor = openSync(
        held,
        O_WRONLY | O_APPEND | O_CREAT | NO_FOLLOW,
        0o600,
      );
      try {
        const stats = fstatSync(descriptor);
        if (!stats.isFile() || stats.nlink !== 1)
          throw new Error("The SQLite barrier's `held` is not its own file");
        writeSync(descriptor, `${line}\n`);
      } finally {
        closeSync(descriptor);
      }
    },
  };
}

/**
 * Stop `port` before each job while the barrier in `directory` is held. Call
 * it before the worker behind `port` starts to listen.
 */
export function holdJobs(port, directory, maxHoldMs = MAX_HOLD_MS) {
  const barrier = openSqliteBarrier(directory);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const waitForRelease = ({ op }) => {
    if (!barrier.isHeld()) return;
    barrier.record(`${op} on worker ${threadId}`);
    const deadline = performance.now() + maxHoldMs;
    while (barrier.isHeld()) {
      if (performance.now() > deadline) return barrier.record("expired");
      Atomics.wait(pause, 0, 0, POLL_MS);
    }
  };
  const listen = port.on;
  port.on = function (event, listener) {
    if (event !== "message") return listen.call(this, event, listener);
    return listen.call(this, event, (job) => {
      waitForRelease(job);
      listener(job);
    });
  };
}
