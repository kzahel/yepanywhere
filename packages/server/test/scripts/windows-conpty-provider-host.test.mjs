import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { requestProviderHost } from "../../../../scripts/provider-runtime-discovery.mjs";
import { startConPty } from "./fixtures/windows-conpty-runner.mjs";
import {
  endpointClosed,
  shutdownTestWrapper,
} from "./fixtures/wrapper-shutdown.mjs";

const root = resolve(import.meta.dirname, "../../../..");
// Plan 213 measured 5.2s for one cold Add-Type. Both launchers run several
// probes around a 20s host startup. Share provider-host-ownership's budgets.
const timeout = 45_000;
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|windir|ComSpec|PATHEXT|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|ProgramData|ProgramFiles|PSModulePath)$/i.test(
      key,
    ),
  ),
);

const controlProbe = `
  import { spawn } from "node:child_process";
  import { once } from "node:events";
  // Neither inherited stream can report the failure. Reserve exit 42 for EBADF.
  const child = spawn(process.execPath, ["-e", \`
    process.stdout.once("error", error => process.exit(error.code === "EBADF" ? 42 : 1));
    process.stdout.write("startup banner");
  \`], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "inherit", "inherit"],
  });
  const [code] = await once(child, "exit");
  if (code !== 42) throw new Error("Expected EBADF, got exit " + code);
  console.log("Observed EBADF");
`;

const attach = `
  import { existsSync } from "node:fs";
  import { setTimeout as delay } from "node:timers/promises";
  import { attachOrStartProviderHost } from "./scripts/attach-or-start-provider-host.mjs";
  const result = await attachOrStartProviderHost();
  if (result.state !== "started") throw new Error(result.error ?? result.state);
  console.log("Launcher started host");
  // Keep the unref'd IPC lease until the test probes the live pipe.
  while (!existsSync(process.env.YA_RELEASE)) await delay(25);
`;

function wrapperControl(events) {
  if (!existsSync(events)) return;
  const lines = readFileSync(events, "utf8").split("\n");
  lines.pop(); // Only consume completed JSONL records.
  const records = lines.map(JSON.parse);
  if (records.some((event) => event.role === "client"))
    return records.find((event) => event.role === "server");
}

async function waitForStartup(runner, dev, events) {
  for (;;) {
    const output = stripVTControlCharacters(runner.output);
    if (output.includes("[ProviderRuntimeHost] wrapper host listening at")) {
      if (!dev && output.includes("Launcher started host")) return;
      if (dev) {
        const control = wrapperControl(events);
        if (control) return control;
      }
    }
    if ((await Promise.race([runner.done, delay(25)])) !== undefined)
      throw new Error(`Launcher exited before readiness\n${runner.output}`);
  }
}

// Inspect options objects independently so an unrelated "inherit" elsewhere
// in the same file cannot mask a regression or require a file-wide exemption.
function checkDetachedStdio(file, source) {
  if (!source.includes("detached")) return;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);

  function check(options) {
    const property = (name) =>
      options.properties.find((p) => p.name?.text === name);
    if (property("detached")?.initializer?.kind !== ts.SyntaxKind.TrueKeyword)
      return;
    const stdio = property("stdio");
    if (!stdio) return;

    const call = options.parent;
    if (ts.isCallExpression(call) && call.expression.getText() === "spawn") {
      const args = call.arguments[1].getText();
      // provider-runtime-host rejects projectService requests on Windows.
      if (
        file === "scripts/provider-project-services.mjs" &&
        args.includes("projectServiceWorkerPath")
      )
        return;
      // runProviderHostRollover only enters the rolling start path on Linux.
      if (
        file ===
          "packages/server/src/sdk/providers/provider-host-rollover.ts" &&
        args.includes('"--rolling"')
      )
        return;
    }

    let value = stdio.initializer;
    if (
      value &&
      ts.isConditionalExpression(value) &&
      value.condition.getText() === "isWindows" &&
      /const isWindows = process\.platform === ["']win32["']/.test(source)
    )
      value = value.whenTrue;

    const safe = (item) =>
      (ts.isStringLiteralLike(item) &&
        ["ignore", "pipe", "overlapped"].includes(item.text)) ||
      (file === "scripts/ya-instance.mjs" &&
        item.getText() === "logFd" &&
        source.includes("const logFd = openSync("));
    const outputs =
      value && ts.isArrayLiteralExpression(value)
        ? value.elements.slice(1, 3)
        : [value];
    expect(
      outputs.every((item) => item && safe(item)),
      `${file}: review detached ${stdio.getText()} on Windows`,
    ).toBe(true);
  }

  function visit(node) {
    if (ts.isObjectLiteralExpression(node)) check(node);
    ts.forEachChild(node, visit);
  }
  visit(tree);
}

describe.runIf(process.platform === "win32")(
  "Windows detached host under ConPTY",
  () => {
    it("keeps detached Windows stdout and stderr off inherited console handles", () => {
      for (const directory of ["scripts", "packages/server/src"]) {
        for (const path of readdirSync(join(root, directory), {
          recursive: true,
        })) {
          if (!/\.[cm]?[jt]sx?$/.test(path) || /\.(test|spec)\./.test(path))
            continue;
          const file = `${directory}/${path.replaceAll("\\", "/")}`;
          checkDetachedStdio(file, readFileSync(join(root, file), "utf8"));
        }
      }
    });

    it("reproduces EBADF on the first inherited stdout write", async ({
      signal,
    }) => {
      const probe = startConPty(controlProbe, {
        cwd: root,
        env,
        timeout,
        signal,
      });
      expect(stripVTControlCharacters(await probe.done)).toContain(
        "Observed EBADF",
      );
    }, 60_000);

    it.for(["attach-or-start", "dev.js"])(
      "serves status after the %s banner and releases the entire tree",
      async (mode, { signal }) => {
        const directory = await mkdtemp(join(tmpdir(), "ya-conpty-"));
        const runtime = join(directory, "host");
        const events = join(directory, "events.jsonl");
        const release = join(directory, "release");
        const dev = mode === "dev.js";
        let runner;
        try {
          if (dev) {
            const fixture = join(
              import.meta.dirname,
              "fixtures/dev-wrapper-child.mjs",
            );
            await writeFile(
              join(directory, "pnpm.cmd"),
              `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`,
            );
          }
          runner = startConPty(
            dev ? 'await import("./scripts/dev.js");' : attach,
            {
              cwd: root,
              timeout,
              signal,
              env: {
                ...env,
                PATH: `${directory}${delimiter}${process.env.PATH}`,
                PORT: "3498",
                MAINTENANCE_PORT: "0",
                YEP_DATA_DIR: join(directory, "data"),
                YEP_PROVIDER_HOST_RUNTIME_DIR: runtime,
                YEP_PROVIDER_HOST_ENABLED: "true",
                YA_TEST_WRAPPER_EVENTS: events,
                YA_RELEASE: release,
              },
            },
          );
          const control = await waitForStartup(runner, dev, events);
          const { controlSocketPath, hostProtocolVersion } = JSON.parse(
            readFileSync(join(runtime, "host.json"), "utf8"),
          );
          expect(controlSocketPath).toMatch(/^\\\\\.\\pipe\\/);
          const status = await requestProviderHost(
            {
              controlSocketPath,
              token: readFileSync(join(runtime, "token"), "utf8").trim(),
              protocolVersion: hostProtocolVersion,
            },
            { op: "status" },
          );
          expect(status).toMatchObject({
            protocolVersion: hostProtocolVersion,
            shuttingDown: false,
          });

          if (dev) await shutdownTestWrapper(runner.child, control);
          else await writeFile(release, "");
          const output = stripVTControlCharacters(await runner.done);
          expect(output).not.toContain("EBADF");
          if (dev) {
            expect(output).toContain("[Shutdown] Control socket shutdown");
            expect(output).toContain("[Shutdown] Cleanup complete");
          }
          expect(await endpointClosed(controlSocketPath)).toBe(true);
          for (const file of ["host.json", "host.lock", "token"])
            expect(existsSync(join(runtime, file)), file).toBe(false);
        } finally {
          if (runner) {
            if (
              runner.child.exitCode === null &&
              runner.child.signalCode === null
            )
              runner.child.kill();
            await runner.done.catch(() => {});
          }
          await rm(directory, { recursive: true, force: true, maxRetries: 5 });
        }
      },
      60_000,
    );
  },
);
