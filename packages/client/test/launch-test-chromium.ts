import { existsSync, readFileSync } from "node:fs";
import { type Browser, chromium } from "@playwright/test";

const systemChromePath = "/opt/google/chrome/chrome";
// Playwright's default browserProcess.close() waits 30s before force-killing,
// which exceeds Vitest's 10s default hookTimeout when Chromium's background
// shutdown threads (macOS QOS_CLASS_BACKGROUND / PRI 4) starve under CPU load.
const GRACEFUL_CLOSE_TIMEOUT_MS = 3_000;

function hasAppArmorUserNamespaceRestriction(): boolean {
  if (process.platform !== "linux") return false;
  try {
    return (
      readFileSync(
        "/proc/sys/kernel/apparmor_restrict_unprivileged_userns",
        "utf8",
      ).trim() === "1"
    );
  } catch {
    return false;
  }
}

async function launchBoundedChromium(options: {
  channel?: "chrome";
  args?: string[];
}): Promise<Browser> {
  const server = await chromium.launchServer({
    host: "127.0.0.1",
    channel: options.channel,
    chromiumSandbox: true,
    args: options.args,
  });
  let browser: Browser;
  try {
    browser = await chromium.connect(server.wsEndpoint());
  } catch (error) {
    await server.kill().catch(() => {});
    throw error;
  }
  const disconnect = browser.close.bind(browser);
  let closePromise: Promise<void> | undefined;
  browser.close = (closeOptions) => {
    closePromise ??= (async () => {
      try {
        await disconnect(closeOptions);
      } finally {
        const timer = setTimeout(() => {
          void server.kill().catch(() => {});
        }, GRACEFUL_CLOSE_TIMEOUT_MS);
        timer.unref();
        try {
          await server.close();
        } finally {
          clearTimeout(timer);
        }
      }
    })();
    return closePromise;
  };
  return browser;
}

export async function launchTestChromium(): Promise<Browser> {
  const override = process.env.YEP_TEST_USE_SYSTEM_CHROME;
  const restrictedLocalHost =
    override === undefined &&
    !process.env.CI &&
    hasAppArmorUserNamespaceRestriction();
  const useSystemChrome =
    override === "1" || (restrictedLocalHost && existsSync(systemChromePath));
  // On macOS, bundled chrome-headless-shell blocks shutdown joining
  // BEST_EFFORT (QOS_CLASS_BACKGROUND) threads that starve under CPU load.
  const args =
    process.platform === "darwin" && !useSystemChrome
      ? ["--disable-best-effort-tasks"]
      : undefined;

  try {
    return await launchBoundedChromium({
      channel: useSystemChrome ? "chrome" : undefined,
      args,
    });
  } catch (error) {
    if (
      restrictedLocalHost &&
      error instanceof Error &&
      /No usable sandbox|Executable doesn't exist/.test(error.message)
    ) {
      const hint = useSystemChrome
        ? "Check the Chrome Stable installation and its AppArmor profile."
        : `Install Google Chrome Stable at ${systemChromePath} to run the client tests with sandboxing enabled.`;
      throw new Error(`Could not start a sandboxed browser. ${hint}`, {
        cause: error,
      });
    }
    throw error;
  }
}
