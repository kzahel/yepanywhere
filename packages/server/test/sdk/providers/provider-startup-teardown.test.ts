/**
 * A provider CLI leads its own process group, so a Provider Host worker that
 * dies while a session starts does not take the CLI with it. The host must
 * already know the CLI by then. Runs the real host code and the real worker.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ProviderRuntimeHost } from "../../../../../scripts/provider-runtime-host.mjs";
import { ProviderMemoryBudget } from "../../../src/sdk/providers/provider-memory-budget.mjs";
import {
  expectTreeStops,
  standInCommand,
} from "../../support/provider-with-helper.js";

const GiB = 2 ** 30;
const hostSupported =
  process.platform === "linux" || process.platform === "darwin";

describe
  .runIf(hostSupported)
  .concurrent(
    "a provider starting in a Provider Host worker",
    { timeout: 45_000 },
    () => {
      let root: string;
      let host: ProviderRuntimeHost;

      beforeAll(async () => {
        // The host's control socket path has to stay short on macOS.
        root = mkdtempSync(
          join(
            process.platform === "darwin" ? "/tmp" : tmpdir(),
            "ya-startup-",
          ),
        );
        // Workers inherit this environment and look their CLI up in it.
        const home = join(root, "home");
        vi.stubEnv("HOME", home);
        const bin = join(home, ".opencode", "bin");
        standInCommand(bin, "opencode");
        standInCommand(bin, "pi");
        vi.stubEnv("CLAUDE_CODE_EXECUTABLE", standInCommand(bin, "claude"));
        vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
        vi.stubEnv("STAND_IN_HANGS", "1");
        host = new ProviderRuntimeHost({
          runtimeDir: root,
          controlSocketPath: join(root, "host.sock"),
          token: "startup",
        });
        host.memoryBudget = new ProviderMemoryBudget({
          limit: "",
          readHost: () => ({ total: 96 * GiB, available: 90 * GiB }),
        });
        await host.start();
      });

      afterAll(async () => {
        await host.shutdown("startup teardown test complete");
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      });

      /** Begin a launch that hangs, and find the worker serving it. */
      async function launch(providerName: string, cwd: string) {
        const outcome = host
          .launch({
            auxiliaryOwned: true,
            providerName,
            projectPath: cwd,
            options: { cwd },
          })
          .then(
            () => "started",
            () => "failed",
          );
        const find = () =>
          [...host.runtimes.values()].find(
            (entry) => entry.projectPath === cwd,
          );
        await vi.waitFor(() => expect(find()).toBeDefined());
        return { worker: find()!, outcome };
      }

      // Both the CLI and its helper ignore SIGTERM, and a killed worker can do
      // nothing for them, so only the host's own sweep ends them.
      it.each(["pi", "opencode", "claude"])(
        "ends %s and its helper when the worker is killed",
        (providerName) =>
          expectTreeStops(async (cwd) => {
            const { worker, outcome } = await launch(providerName, cwd);
            return async () => {
              process.kill(-worker.processGroupId, "SIGKILL");
              await outcome;
            };
          }),
      );

      it("ends Pi and its helper when the launch is cancelled", () =>
        expectTreeStops(async (cwd) => {
          const { worker, outcome } = await launch("pi", cwd);
          return async () => {
            await host.terminateRuntime(worker.runtimeId, "startup cancelled");
            expect(await outcome).toBe("failed");
          };
        }));

      it("ends a CLI reported after its worker's cleanup", () =>
        expectTreeStops(async (cwd) => {
          const { spawn } = await import("node:child_process");
          const child = spawn(standInCommand(cwd), [], { cwd, detached: true });
          return () =>
            host.handleWorkerMessage(
              { state: "closing" },
              { type: "providerPid", pid: child.pid },
            );
        }));
    },
  );
