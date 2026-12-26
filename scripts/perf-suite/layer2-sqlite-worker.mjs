/**
 * What the probe starts in place of the measured server's provider SQLite
 * worker: that same worker, with its SQL counted and, when the run asks for
 * it, stopped by a barrier.
 */
import { DatabaseSync, StatementSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { countSql } from "./layer2-sql-counts.mjs";
import { holdJobs } from "./sqlite-barrier.mjs";

const { barrier, counts, worker } = workerData.layer2;
countSql({ DatabaseSync, StatementSync }, (metric, amount = 1) =>
  counts.postMessage([metric, amount]),
);
if (barrier) holdJobs(parentPort, barrier);
await import(worker);
