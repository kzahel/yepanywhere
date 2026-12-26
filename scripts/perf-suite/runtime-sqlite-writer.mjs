/**
 * Stands in for a provider's CLI: opens its database for writing under Node or
 * Bun, in this process to seed it or in another to write and lock it.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import process from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { within } from "./runtime-cleanup.mjs";

const requireBuiltin = createRequire(import.meta.url);
/** Far beyond any statement here: past it the other process is stuck. */
const WRITER_LIMIT_MS = 10_000;

export function openWritable(file) {
  if (process.versions.bun) {
    const { Database } = requireBuiltin("bun:sqlite");
    return new Database(file, { create: true, readwrite: true });
  }
  const { DatabaseSync } = requireBuiltin("node:sqlite");
  return new DatabaseSync(file);
}

/**
 * Start the other process on `file`. `run(sql)` answers once the statements
 * have finished there, so a transaction it leaves open is held until ended.
 * A process that does not answer or end in time is killed.
 */
export function startWriterProcess(
  file,
  {
    command = [fileURLToPath(import.meta.url), "--writer", file],
    limitMs = WRITER_LIMIT_MS,
  } = {},
) {
  const child = spawn(process.execPath, command, {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const exited = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  // Writing to a process that has ended is reported by the read that follows.
  child.stdin.on("error", () => {});
  const orKill = async (label, promise) => {
    try {
      return await within(limitMs, label, promise);
    } catch (error) {
      child.kill("SIGKILL");
      throw error;
    }
  };
  return {
    child,
    async run(sql) {
      child.stdin.write(`${JSON.stringify(sql)}\n`);
      const { value, done } = await orKill("The writer", lines.next());
      if (done) throw new Error("The writer process ended early");
      if (value !== "done") throw new Error(`The writer failed: ${value}`);
    },
    async close() {
      child.stdin.end();
      await orKill("The writer's exit", exited);
    },
  };
}

if (process.argv[2] === "--writer") {
  const database = openWritable(process.argv[3]);
  for await (const line of createInterface({ input: process.stdin })) {
    try {
      database.exec(JSON.parse(line));
      console.log("done");
    } catch (error) {
      console.log(error.message.replaceAll("\n", " "));
    }
  }
  database.close();
}
