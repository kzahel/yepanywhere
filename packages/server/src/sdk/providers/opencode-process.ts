import type { ChildProcess } from "node:child_process";
import { getLogger } from "../../logging/logger.js";
import { spawnCliProcess } from "../../utils/cliProcessLaunch.js";
import {
  processTreeSpawnOptions,
  signalProcessTree,
} from "../../utils/processTree.js";
import { stripYaControlPlaneCredentials } from "./env-filter.js";

/**
 * Start `opencode serve` on `port`; stop it with `stopProcessTree`. A password
 * marks a protected runtime, which also listens on loopback only.
 */
export function spawnOpenCodeServer(
  opencodePath: string,
  {
    cwd,
    port,
    password,
  }: { cwd: string; port: number; password: string | undefined },
): ChildProcess {
  const log = getLogger();
  const server = spawnCliProcess(
    opencodePath,
    [
      "serve",
      "--port",
      String(port),
      ...(password ? ["--hostname", "127.0.0.1"] : []),
      "--print-logs",
    ],
    {
      ...processTreeSpawnOptions,
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: stripYaControlPlaneCredentials({
        ...process.env,
        ...(password
          ? {
              OPENCODE_SERVER_USERNAME: "opencode",
              OPENCODE_SERVER_PASSWORD: password,
            }
          : {}),
      }),
    },
  );
  stopServerAtExit(server);
  server.on("error", (error) => {
    log.debug({ error: error.message }, "OpenCode server process failed");
  });
  server.stdout.on("data", (chunk: Buffer) => {
    log.debug(
      { port, line: chunk.toString().trim() },
      "OpenCode server stdout",
    );
  });
  server.stderr.on("data", (chunk: Buffer) => {
    log.debug(
      { port, line: chunk.toString().trim() },
      "OpenCode server stderr",
    );
  });
  return server;
}

const servers = new Set<ChildProcess>();

function stopServersAtExit(): void {
  for (const server of servers) signalProcessTree(server, "SIGTERM");
}

/**
 * Stop this server if YA's process exits first. It leads its own process
 * group, so ending ours does not end it, and the Provider Host learns its pid
 * only once the session has started; without this, a worker that ends during
 * startup could leave it running.
 */
function stopServerAtExit(server: ChildProcess): void {
  if (!server.pid) return;
  if (servers.size === 0) process.on("exit", stopServersAtExit);
  servers.add(server);
  server.once("exit", () => {
    servers.delete(server);
    if (servers.size === 0) process.off("exit", stopServersAtExit);
  });
}
