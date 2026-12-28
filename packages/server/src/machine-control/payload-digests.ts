import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

export interface PayloadFile {
  /** Absolute path, already checked to stay inside the installation. */
  file: string;
  byteLength: number;
  sha256: string;
}

const MAX_THREADS = 16;
const FILES_PER_THREAD = 64;

// Plain JavaScript evaluated by each thread, so source, built and Bun servers
// need no separate worker asset. Threads take the next index until none remain
// or one of them fails.
const THREAD_SOURCE = `
const { closeSync, lstatSync, openSync, readSync, realpathSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { parentPort, workerData } = require("node:worker_threads");
const { files, state } = workerData;
const buffer = Buffer.allocUnsafe(256 * 1024);
const check = ({ file, byteLength, sha256 }) => {
  const info = lstatSync(file);
  if (!info.isFile() || info.size !== byteLength || realpathSync.native(file) !== file)
    return "Machine Control payload identity mismatch";
  const hash = createHash("sha256");
  const handle = openSync(file, "r");
  try {
    for (let size; (size = readSync(handle, buffer, 0, buffer.length, null)) > 0; )
      hash.update(buffer.subarray(0, size));
  } finally { closeSync(handle); }
  return hash.digest("hex") === sha256 ? undefined : "Machine Control payload digest mismatch";
};
let checked = 0;
let failure;
while (!failure && !Atomics.load(state, 1)) {
  const index = Atomics.add(state, 0, 1);
  if (index >= files.length) break;
  try { failure = check(files[index]); }
  catch (error) { failure = "Machine Control payload unreadable: " + error.message; }
  checked++;
}
if (failure) Atomics.store(state, 1, 1);
parentPort.postMessage({ checked, failure });
`;

/**
 * Check every payload file's identity and full-byte digest.
 *
 * The cost is waiting, not hashing: on Windows the first open of each file can
 * block for many milliseconds, and one at a time that took 20-46 seconds for
 * about 2,350 files, long enough to exhaust a provider worker's startup
 * budget. Threads with synchronous reads are used because concurrent promises
 * would still queue behind libuv's four-thread pool.
 */
export async function verifyPayloadDigests(
  files: readonly PayloadFile[],
): Promise<void> {
  const threads = Math.min(
    MAX_THREADS,
    Math.max(4, availableParallelism()),
    Math.ceil(files.length / FILES_PER_THREAD),
  );
  const state = new Int32Array(new SharedArrayBuffer(8));
  const results = await Promise.all(
    Array.from({ length: threads }, () => runThread(files, state)),
  );
  let checked = 0;
  for (const result of results) {
    if (result.failure) throw new Error(result.failure);
    checked += result.checked;
  }
  if (checked !== files.length)
    throw new Error("Machine Control payload verification was incomplete");
}

function runThread(files: readonly PayloadFile[], state: Int32Array) {
  return new Promise<{ checked: number; failure?: string }>(
    (resolve, reject) => {
      const worker = new Worker(THREAD_SOURCE, {
        eval: true,
        execArgv: [],
        workerData: { files, state },
      });
      worker.once("message", resolve);
      worker.once("error", (error) => {
        Atomics.store(state, 1, 1);
        reject(error);
      });
      worker.once("exit", () =>
        reject(new Error("Machine Control payload verification stopped")),
      );
    },
  );
}
