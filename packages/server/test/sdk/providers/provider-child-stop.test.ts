/**
 * Stopping a provider stops the CLI and the processes it started, including
 * ones that ignore SIGTERM. Every case runs real processes.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { ownedClaudeProcess } from "../../../src/sdk/providers/claude-child-process.js";
import { ClaudeProvider } from "../../../src/sdk/providers/claude.js";
import { CodexAppServerClient } from "../../../src/sdk/providers/codex-app-server-client.js";
import { OpenCodeProvider } from "../../../src/sdk/providers/opencode.js";
import { PiProvider } from "../../../src/sdk/providers/pi.js";
import { processTreeSpawnOptions } from "../../../src/utils/processTree.js";
import {
  expectTreeStops,
  standIn,
  standInCommand,
} from "../../support/provider-with-helper.js";

// The real SDK transport, launching the stand-in as Claude Code.
vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => {
  const sdk = await original<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...sdk,
    query: (params: Parameters<typeof sdk.query>[0]) =>
      sdk.query({
        ...params,
        options: { ...params.options, pathToClaudeCodeExecutable: standIn },
      }),
  };
});

// The cases mostly wait out each provider's grace period, so they overlap.
describe.concurrent("stopping a provider", { timeout: 30_000 }, () => {
  it("forces an OpenCode server and its helper", () =>
    expectTreeStops(async (cwd) => {
      const provider = new OpenCodeProvider({
        opencodePath: standInCommand(cwd),
      });
      const session = await provider.startSession({ cwd });
      expect(session.isProcessAlive?.()).toBe(true);
      return () => session.abort();
    }));

  it("forces a Pi process and its helper", () =>
    expectTreeStops(async (cwd) => {
      const provider = new PiProvider({
        piPath: process.platform === "win32" ? standIn : standInCommand(cwd),
      });
      const session = await provider.startSession({ cwd });
      expect(session.isProcessAlive?.()).toBe(true);
      return () => session.abort();
    }));

  it("forces a Claude process and its helper", () =>
    expectTreeStops(async (cwd) => {
      const session = await new ClaudeProvider().startSession({ cwd });
      const drained = (async () => {
        for await (const _ of session.iterator);
      })().catch(() => {});
      return async () => {
        expect(session.isProcessAlive?.()).toBe(true);
        await session.abort();
        await drained;
        await vi.waitFor(() => expect(session.isProcessAlive?.()).toBe(false), {
          timeout: 8_000,
        });
      };
    }));

  it("forces a Codex app-server and its helper before close resolves", () =>
    expectTreeStops(async (cwd) => {
      const client = new CodexAppServerClient(
        standInCommand(cwd),
        cwd,
        process.env,
      );
      await client.connect();
      return () => client.close();
    }));

  it("stops Claude's helper when the SDK closes a query without aborting", () =>
    expectTreeStops(async (cwd) => {
      const child = spawn(process.execPath, [standIn], {
        ...processTreeSpawnOptions,
        cwd,
        env: { ...process.env, STAND_IN_HONORS_SIGTERM: "1" },
      });
      const owned = ownedClaudeProcess(child, new AbortController().signal);
      return async () => {
        const exited = once(child, "exit");
        expect(owned.kill("SIGTERM")).toBe(true);
        expect(owned.killed).toBe(true);
        await exited;
        // The SDK's SIGKILL timer outlives the process it was set for.
        expect(owned.kill("SIGKILL")).toBe(false);
      };
    }));

  it("stops an OpenCode server whose worker exits during startup", ({
    onTestFinished,
  }) =>
    expectTreeStops(async (cwd) => {
      const module = new URL(
        "../../../src/sdk/providers/opencode-process.ts",
        import.meta.url,
      );
      const worker = spawn(
        process.execPath,
        [
          "--conditions=source",
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `const { spawnOpenCodeServer } = await import(${JSON.stringify(module.href)});
           spawnOpenCodeServer(${JSON.stringify(standInCommand(cwd))}, { cwd: ${JSON.stringify(cwd)}, port: 0 });
           process.stdin.once("data", () => process.exit(0));`,
        ],
        {
          env: { ...process.env, STAND_IN_HONORS_SIGTERM: "1" },
          stdio: ["pipe", "ignore", "inherit"],
        },
      );
      onTestFinished(() => {
        worker.kill("SIGKILL");
      });
      return () => worker.stdin?.write("exit\n");
    }));
});
