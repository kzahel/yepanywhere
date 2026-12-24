/**
 * Stands in for the `pi`, `opencode`, `claude` and `codex` CLIs in stop tests.
 * It starts a helper, writes both pids to `pids.json` in its working directory
 * and then answers enough of each protocol for a session to start, or nothing
 * if STAND_IN_HANGS is set. Both ignore SIGTERM unless STAND_IN_HONORS_SIGTERM
 * is set. Both end by themselves after a minute, so no failed or interrupted
 * test can leave them running.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("0.85.1");
  process.exit(0);
}

const LIFETIME_MS = 60_000;
setTimeout(() => process.exit(1), LIFETIME_MS);
const stubborn = !process.env.STAND_IN_HONORS_SIGTERM;
if (stubborn) process.on("SIGTERM", () => {});
const helper = spawn(
  process.execPath,
  [
    "-e",
    `${stubborn ? 'process.on("SIGTERM", () => {});' : ""}
     setTimeout(() => process.exit(1), ${LIFETIME_MS});
     console.log("ready");`,
  ],
  { stdio: ["ignore", "pipe", "ignore"] },
);
await once(helper.stdout, "data");
writeFileSync("pids.tmp", JSON.stringify([process.pid, helper.pid]));
renameSync("pids.tmp", "pids.json");

if (process.env.STAND_IN_HANGS) {
  // The session never finishes starting.
} else if (args[0] === "serve") {
  createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(request.method === "POST" ? '{"id":"ses_stop"}' : "[]");
  }).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1");
} else if (args.includes("rpc")) {
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, type } = JSON.parse(line);
    const data =
      type === "get_state" ? { sessionId: "stop" } : { commands: [] };
    console.log(
      JSON.stringify({
        type: "response",
        id,
        command: type,
        success: true,
        data,
      }),
    );
  });
}
