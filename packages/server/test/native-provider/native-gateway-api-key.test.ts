import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { legacyGatewayServiceEntry } from "@yep-anywhere/shared";
import { expect, it, vi } from "vitest";
import { syncGatewayServiceExports } from "../../src/sdk/providers/gatewayServiceExport.js";
import { nativeFixture } from "./fixture.js";
import { modelServer } from "./model-server.js";
import { nativeExecutable } from "./runtimes.js";
import { providers } from "./selection.js";

const exec = promisify(execFile);
const apiKey = 'sk-native "$fixture"\\key';

/**
 * How many processes show this text in their arguments, which any user of the
 * computer can list. A count, so a failure does not print those arguments.
 */
async function processesShowing(text: string): Promise<number> {
  const { stdout } = await exec("ps", ["-A", "-ww", "-o", "args="], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.split("\n").filter((line) => line.includes(text)).length;
}

const keyed = providers.filter(
  (provider) => provider === "codex-oss" || provider === "claude-gateway",
);

it.skipIf(process.platform === "win32").each(keyed)(
  "%s authenticates with a service's API key without exposing it",
  { timeout: 15_000 },
  async (provider) => {
    const f = await nativeFixture(provider, "gentle", {
      gatewayApiKey: apiKey,
      // The user's own credential must not reach the service either.
      claudeUserEnv: { ANTHROPIC_AUTH_TOKEN: "users-own-token" },
    });
    try {
      const turn = await f.model.next(10_000);
      // Seeing the child at all is what makes the key's absence evidence.
      expect(
        await processesShowing(
          provider === "codex-oss"
            ? 'model_providers.ya_owned.env_key="CODEX_GATEWAY_API_KEY"'
            : f.executable,
        ),
      ).toBeGreaterThan(0);
      expect(await processesShowing("sk-native")).toBe(0);
      turn.finish("KEYED_REPLY");
      await f.output("KEYED_REPLY");
      await f.idle();
      expect(f.model.failures).toEqual([]);
      expect(f.errors).toEqual([]);
      expect(JSON.stringify(f.diagnostics)).not.toContain("sk-native");
    } finally {
      await f.close();
    }
  },
);

it.runIf(providers.includes("codex-oss"))(
  "a Codex turn error does not repeat a key the service echoed",
  { timeout: 15_000 },
  async () => {
    const f = await nativeFixture("codex-oss", "gentle", {
      gatewayApiKey: apiKey,
    });
    try {
      (await f.model.next(10_000)).fail(400, `Rejected Bearer ${apiKey}`);
      await vi.waitFor(
        () =>
          expect(JSON.stringify(f.events)).toContain(
            "Rejected Bearer [REDACTED]",
          ),
        10_000,
      );
      const visible = JSON.stringify([f.events, f.diagnostics, f.errors]);
      expect(visible).not.toContain("sk-native");
    } finally {
      await f.close();
    }
  },
);

it.runIf(providers.includes("codex-oss"))(
  "an exported Codex profile authenticates a terminal session",
  { timeout: 15_000 },
  async () => {
    const f = await nativeFixture("codex-oss", "gentle", {
      gatewayApiKey: apiKey,
    });
    const endpoint = await modelServer("responses", { requiredBearer: apiKey });
    try {
      (await f.model.next(10_000)).finish("SESSION_DONE");
      await f.idle();
      await syncGatewayServiceExports({
        services: [
          {
            ...legacyGatewayServiceEntry(endpoint.url),
            apiKey,
            codexEnabled: true,
          },
        ],
        enabled: true,
        paths: {
          codexHome: f.environment.CODEX_HOME!,
          claudeHome: join(f.root, "exported-claude"),
        },
        piAgentDir: join(f.root, "exported-pi"),
      });
      const terminal = exec(
        nativeExecutable("codex-oss"),
        ["exec", "-p", "ya-default", "--skip-git-repo-check", "-m", "m", "hi"],
        { cwd: f.project, env: f.environment },
      );
      terminal.child.stdin?.end();
      const turn = await Promise.race([
        endpoint.next(10_000),
        terminal.then(({ stderr }) => {
          throw Error(`codex exited before its request: ${stderr}`);
        }),
      ]);
      turn.finish("TERMINAL_REPLY");
      expect((await terminal).stdout).toContain("TERMINAL_REPLY");
      expect(endpoint.failures).toEqual([]);
    } finally {
      await endpoint.close();
      await f.close();
    }
  },
);
