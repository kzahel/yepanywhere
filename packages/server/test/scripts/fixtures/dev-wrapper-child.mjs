#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";

const isBuild = process.argv.includes("build");
const role = isBuild
  ? "build"
  : process.argv[process.argv.indexOf("--filter") + 1].split("/").pop();
const generation = process.env.YEP_SERVER_GENERATION;
const token = process.env.YEP_DEV_WRAPPER_TOKEN;
const port = Number(process.env.YEP_DEV_WRAPPER_PORT);
let httpPort;
if (!isBuild) {
  const server = createServer((request, response) => {
    response.end(JSON.stringify(process.pid), () => {
      if (role === "server" && request.url === "/fixture/safe-exit")
        process.exit(0);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  httpPort = server.address().port;
}
if (role === "server") {
  await new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.setEncoding("utf8");
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.end(
        `${JSON.stringify({ token, op: "registerBackend", generation, pid: process.pid })}\n`,
      );
    });
    let response = "";
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.once("end", () => {
      const result = JSON.parse(response);
      if (result.ok) resolve();
      else reject(new Error(result.error));
    });
  });
}
appendFileSync(
  process.env.YA_TEST_WRAPPER_EVENTS,
  `${JSON.stringify({
    role,
    pid: process.pid,
    port,
    token,
    generation,
    httpPort,
    nodeEnv: process.env.NODE_ENV,
    distPath: process.env.CLIENT_DIST_PATH,
    providerHostEnabled: process.env.YEP_PROVIDER_HOST_ENABLED,
  })}\n`,
);
if (isBuild) {
  if (existsSync(`${process.env.YA_TEST_WRAPPER_EVENTS}.fail`)) process.exit(1);
  const directory = process.argv[process.argv.indexOf("--outDir") + 1];
  mkdirSync(join(directory, "assets"), { recursive: true });
  writeFileSync(
    join(directory, "assets", `app-${process.pid}.js`),
    "export {};",
  );
  writeFileSync(
    join(directory, "index.html"),
    "<!doctype html><title>built</title>",
  );
}
