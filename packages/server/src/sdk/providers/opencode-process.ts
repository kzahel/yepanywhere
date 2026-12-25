import type { ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { getLogger } from "../../logging/logger.js";
import { spawnCliProcess } from "../../utils/cliProcessLaunch.js";
import {
  processTreeSpawnOptions,
  stopProcessTreeAtExit,
} from "../../utils/processTree.js";
import { stripYaControlPlaneCredentials } from "./env-filter.js";
import type { StartSessionOptions } from "./types.js";

export async function availableLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if (!address || typeof address === "string")
    throw new Error("OpenCode loopback port is unavailable");
  return address.port;
}

/**
 * Start `opencode serve` on `port`; stop it with `stopProcessTree`. A password
 * marks a protected runtime, which also listens on loopback only.
 */
export function runOpenCodeServer(
  opencodePath: string,
  options: Pick<StartSessionOptions, "cwd" | "onProviderSpawned">,
  port: number,
  password: string | undefined,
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
      cwd: options.cwd,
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
  options.onProviderSpawned?.(server.pid);
  stopProcessTreeAtExit(server);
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
