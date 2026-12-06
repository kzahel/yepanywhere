/**
 * Serves the fictional marketing workspace (the one the website screenshots
 * and /demo/ use) to native apps, for store screenshot capture:
 *
 *   pnpm --filter @yep-anywhere/client exec tsx scripts/native-store-fixture.ts
 *
 * Unlike the browser capture, a native app signs in over the encrypted
 * direct route, so this configures a throwaway SRP login in the fixture's
 * data directory. When ready it prints one line to stdout,
 * `YA_STORE_FIXTURE_READY {"endpoint","username","password"}`, and serves
 * until stdin closes or it receives SIGINT/SIGTERM. The server, its data,
 * HOME, provider stores and Git repositories all live in one temporary
 * directory removed on exit; the developer's own YA data is never read.
 */
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteAccessService } from "../../server/src/remote-access/index.js";
import { InstallService } from "../../server/src/services/InstallService.js";
import {
  disposeYaServerProcess,
  startYaServerProcess,
  type YaServerProcess,
} from "../e2e/support/ya-server-process.js";
import {
  SESSIONS,
  seedMarketingWorkspace,
  writeAgyStub,
} from "./marketing-fixtures";

const USERNAME = "alex-dev";

async function main(): Promise<void> {
  // realpath: macOS tmpdir is a symlink, and project paths must match the
  // HOME the server sees so they display as ~/code/<repo>.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ya-store-")));
  let server: YaServerProcess | undefined;
  let cleaning: Promise<void> | undefined;
  const cleanup = () =>
    (cleaning ??= (async () => {
      if (server) await disposeYaServerProcess(server);
      rmSync(root, { recursive: true, force: true });
    })());
  const stop = (code: number) =>
    void cleanup().finally(() => process.exit(code));
  process.once("SIGINT", () => stop(0));
  process.once("SIGTERM", () => stop(0));
  process.on("unhandledRejection", (reason) => {
    console.error("[store-fixture] stopping:", reason);
    stop(1);
  });
  try {
    const home = join(root, "home");
    const paths = {
      tempDir: root,
      profileDir: home,
      dataDir: join(root, "ya-data"),
      claudeSessionsDir: join(home, "claude", "projects"),
      codexSessionsDir: join(home, "codex", "sessions"),
      geminiSessionsDir: join(home, ".gemini", "tmp"),
    };
    for (const dir of Object.values(paths)) mkdirSync(dir, { recursive: true });
    seedMarketingWorkspace({
      home,
      claudeSessionsDir: paths.claudeSessionsDir,
      codexSessionsDir: paths.codexSessionsDir,
      antigravityStore: join(home, ".gemini", "antigravity-cli"),
      now: Date.now(),
    });
    const install = new InstallService({ dataDir: paths.dataDir });
    await install.initialize();
    await install.recordSuccessfulProviders(["claude", "codex", "antigravity"]);
    writeFileSync(
      join(paths.dataDir, "onboarding.json"),
      JSON.stringify({ complete: true }),
    );
    // The SRP identity is stored with the relay configuration; no relay
    // client starts for this unused address.
    const password = `store-${randomBytes(12).toString("hex")}`;
    const remote = new RemoteAccessService({ dataDir: paths.dataDir });
    await remote.initialize();
    await remote.setRelayConfig({
      url: "wss://unused.invalid/ws",
      username: USERNAME,
    });
    await remote.configure(password);
    await remote.waitForPendingWrites();

    server = await startYaServerProcess({
      label: "native store fixture",
      standalone: { providerHostEnabled: false },
      profilePaths: paths,
      env: { ANTIGRAVITY_ACP_PATH: writeAgyStub(root) },
      startupDeadline: Date.now() + 60_000,
    });
    for (const session of Object.values(SESSIONS)) {
      const response = await fetch(
        `${server.baseUrl}/api/sessions/${session.id}/metadata`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "X-Yep-Anywhere": "true",
          },
          body: JSON.stringify({ title: session.title }),
        },
      );
      if (!response.ok)
        throw new Error(`Renaming ${session.id}: HTTP ${response.status}`);
    }
    process.stdout.write(
      `YA_STORE_FIXTURE_READY ${JSON.stringify({
        endpoint: `ws://127.0.0.1:${server.port}/api/ws`,
        username: USERNAME,
        password,
      })}\n`,
    );
    process.stdin.resume();
    await new Promise((done) => process.stdin.once("close", done));
    stop(0);
  } catch (error) {
    console.error(
      error instanceof Error ? (error.stack ?? error.message) : error,
    );
    stop(1);
  }
}

void main();
