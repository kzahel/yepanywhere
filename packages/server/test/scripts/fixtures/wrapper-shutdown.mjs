import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { processIdentityState } from "../../../../../scripts/provider-process-identity.mjs";

export function windowsOwnedProcessGone(identity) {
  try {
    process.kill(identity.pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
  return processIdentityState(identity) !== "same";
}

export function endpointClosed(path) {
  if (process.platform !== "win32") return !existsSync(path);
  return new Promise((resolve) => {
    const socket = createConnection(path);
    socket.setTimeout(1_000, () => socket.destroy());
    socket.once("connect", () => socket.destroy());
    socket.once("close", () => resolve(false));
    socket.once("error", (error) => resolve(error.code === "ENOENT"));
  });
}

export async function shutdownTestWrapper(wrapper, connection) {
  if (wrapper.exitCode !== null || wrapper.signalCode !== null) return;
  if (process.platform !== "win32") {
    wrapper.kill("SIGTERM");
    return;
  }
  const { port, token } = connection;
  await new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(port) });
    let response = "";
    socket.setTimeout(5_000, () =>
      socket.destroy(new Error("Wrapper shutdown request timed out")),
    );
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.end(`${JSON.stringify({ token, op: "shutdown" })}\n`);
    });
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.once("end", () => {
      if (response === '{"ok":true}\n') resolve();
      else reject(new Error(`Wrapper shutdown was rejected: ${response}`));
    });
  });
}
