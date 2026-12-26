/**
 * Stands in for a provider's CLI: opens its database for writing under Node or
 * Bun, in this process to seed it or in another to write and lock it.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import process from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const requireBuiltin = createRequire(import.meta.url);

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
 */
export function startWriterProcess(file) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), "--writer", file],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const exited = once(child, "exit");
  return {
    async run(sql) {
      child.stdin.write(`${JSON.stringify(sql)}\n`);
      const { value, done } = await lines.next();
      if (done) throw new Error("The writer process ended early");
      if (value !== "done") throw new Error(`The writer failed: ${value}`);
    },
    async close() {
      child.stdin.end();
      await exited;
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
